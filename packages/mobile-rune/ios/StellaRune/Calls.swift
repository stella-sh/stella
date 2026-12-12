import AVFoundation
import CallKit
import PushKit
import UIKit
import UserNotifications
import WebRTC
#if STELLA_DEV
import CryptoKit
#endif

/// One CallKit UUID per *call*, not per SFU session. All state lives on the main
/// queue. Reconnecting replaces the media peer, never the CallKit call.
final class Calls: NSObject, PKPushRegistryDelegate, CXProviderDelegate {
  static let shared = Calls()
  typealias Message = [String: Any]
  private final class Call {
    let id: String, conversation: String, title: String, uuid = UUID()
    var until: Double = 0
    var accepted = false, reported = false, outgoing = false, started = false, connected = false
    var reporting = false, answerRequested = false
    var muted = false
    var selfMuteActions = Set<UUID>()
    var peerID: String?
    var media: CallMedia?
    var deadline: Timer?
    init?(_ m: Message) {
      guard let id = m["callId"] as? String, !id.isEmpty,
            let conversation = m["conversationId"] as? String, !conversation.isEmpty else { return nil }
      self.id = id; self.conversation = conversation
      title = String((m["title"] as? String ?? "Stella").prefix(128))
      until = (m["until"] as? NSNumber)?.doubleValue ?? Double(m["until"] as? String ?? "") ?? 0
    }
    var identity: Message { ["callId": id, "conversationId": conversation] }
    var handle: CXHandle { CXHandle(type: .generic, value: title.isEmpty ? "Stella" : title) }
    var update: CXCallUpdate {
      let u = CXCallUpdate()
      u.remoteHandle = handle; u.localizedCallerName = title
      u.supportsDTMF = false; u.supportsGrouping = false; u.supportsUngrouping = false; u.supportsHolding = false
      return u
    }
  }

  private let defaults = UserDefaults.standard
  private let provider: CXProvider = {
    let config = CXProviderConfiguration()
    config.supportedHandleTypes = [.generic]; config.maximumCallsPerCallGroup = 1; config.maximumCallGroups = 1
    config.supportsVideo = true
    // Redial isn't a phone-number operation, and names don't belong in the recents database.
    config.includesCallsInRecents = false
    return CXProvider(configuration: config)
  }()
  private let controller = CXCallController()
  private let audio = CallAudio()
  private var current: Call?
  private var registry: PKPushRegistry?
  private var voip: String?, apns: String?
  private var ready = false
  private var pending: [Message] = []
  private var ringing: Timer?
  private var backgroundTask = UIBackgroundTaskIdentifier.invalid
  private var backgroundDeadline: Timer?
  private var registration: [String: String] {
    get { defaults.dictionary(forKey: "calls.registration") as? [String: String] ?? [:] }
    set { defaults.set(newValue, forKey: "calls.registration") }
  }
  private var now: Double { Date().timeIntervalSince1970 * 1000 }
  var active: Bool { current?.accepted == true }

  func setUp() {
    RTCSetMinDebugLogLevel(.none)
    provider.setDelegate(self, queue: .main)
    if !registration.isEmpty { registerPush() }
    NotificationCenter.default.addObserver(forName: Notification.Name("StellaCallEnded"), object: nil, queue: .main) { [weak self] n in
      if let data = n.userInfo as? Message { self?.cancel(data) }
    }
    PhoneScreen.observe(.background) { [self] in
      guard let c = current else { return }
      if !c.accepted && !c.reported { report(c) }
      c.media?.visibility(false)
    }
    PhoneScreen.observe(.foreground) { [self] in current?.media?.visibility(true) }
  }

  func jsGone() {
    ready = false
    if let c = current, c.accepted { finish(c, reason: .failed) }
  }

  // TS reasserts ownership once it has the signed-in account and calls are
  // enabled. A VoIP push can arrive before that, without a phone scene at all.
  private func register(_ m: Message) {
    var next: [String: String] = [:]
    if let owner = m["owner"] as? String, !owner.isEmpty, let device = m["deviceId"] as? String, !device.isEmpty {
      next = ["owner": owner, "deviceId": device]
    }
    if next != registration {
      if let c = current { finish(c, reason: .failed) }
      defaults.removeObject(forKey: "calls.dismissed")
      pending.removeAll(); registration = next
    }
    ready = !next.isEmpty
    guard ready else {
      registry?.desiredPushTypes = []; registry = nil; voip = nil
      return
    }
    for action in pending { PhoneRequests.event("rtc", action) }
    pending.removeAll()
    registerPush(); sendToken()
  }

  private func registerPush() {
    guard registry == nil, App.launchSettings["STELLA_PUSH"] != "0" else { return }
    let r = PKPushRegistry(queue: .main)
    registry = r; r.delegate = self; r.desiredPushTypes = [.voIP]
    // Silent cancellations use the ordinary token, not the VoIP token.
    UIApplication.shared.registerForRemoteNotifications()
  }

  func apnsToken(_ data: Data) {
    apns = data.map { String(format: "%02x", $0) }.joined(); sendToken()
  }
  func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
    guard registry === self.registry, type == .voIP else { return }
    voip = credentials.token.map { String(format: "%02x", $0) }.joined(); sendToken()
  }
  func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    if registry === self.registry && type == .voIP { voip = nil }
  }
  private func sendToken() {
    guard ready, let voip, let owner = registration["owner"], let id = Bundle.main.bundleIdentifier else { return }
    var fields: Message = ["kind": "token", "token": voip, "development": Push.apsEnvironment() == "development", "appId": id, "owner": owner]
    if let apns { fields["apnsToken"] = apns }
    PhoneRequests.event("rtc", fields)
  }

  private func action(_ kind: String, _ c: Call, _ extras: Message = [:]) {
    var event = c.identity
    event["kind"] = kind
    event.merge(extras) { _, new in new }
    if ready { PhoneRequests.event("rtc", event) } else { pending.append(event) }
  }

  /// Remember cancellations delivered out of order, including across a cold start.
  private var dismissed: [String: Double] {
    (defaults.dictionary(forKey: "calls.dismissed") as? [String: Double] ?? [:]).filter { $0.value > now }
  }
  private func dismiss(_ id: String) {
    var entries = dismissed; entries[id] = now + 120_000
    defaults.set(entries, forKey: "calls.dismissed")
  }
  private func forHere(_ data: Message) -> Bool {
    guard let device = registration["deviceId"] else { return false }
    return device == data["deviceId"] as? String
  }
  private func cancel(_ data: Message) {
    guard forHere(data), let id = data["callId"] as? String else { return }
    dismiss(id)
    if let c = current, c.id == id, !c.accepted { finish(c, reason: .remoteEnded) }
  }
  func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
    incoming(payload.dictionaryPayload as? Message ?? [:], done: completion)
  }
  private func incoming(_ m: Message, done: @escaping () -> Void) {
    // Every VoIP push must be reported to CallKit in this delegate turn.
    // Don't expose a caller for stale, misaddressed or already-cancelled pushes.
    guard m["kind"] as? String == "social-ring", forHere(m), let call = Call(m),
          call.until > now, dismissed[call.id] == nil, current == nil || current?.id == call.id else {
      let uuid = UUID(), u = CXCallUpdate()
      u.remoteHandle = CXHandle(type: .generic, value: "Stella")
      provider.reportNewIncomingCall(with: uuid, update: u) { [self] error in
        if error == nil { provider.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded) }
        done()
      }
      return
    }
    if current == nil { beginRing(call) }
    // A duplicate reports the existing UUID (CallKit rejects it as already present).
    if let c = current { report(c, done: done) }
  }

  private func report(_ c: Call, done: @escaping () -> Void = {}) {
    stopSound()
    let duplicate = c.reported
    c.reported = true
    if !duplicate { c.reporting = true }
    provider.reportNewIncomingCall(with: c.uuid, update: c.update) { [self] error in
      DispatchQueue.main.async {
        defer { done() }
        guard !duplicate else { return }
        c.reporting = false
        guard self.current === c else {
          if error == nil { self.provider.reportCall(with: c.uuid, endedAt: Date(), reason: .remoteEnded) }
          return
        }
        if error != nil {
          // E.g. filtered by Focus. Don't start a second audible ring.
          c.reported = false
          if c.accepted { self.start(c) }
        } else if c.accepted { self.answer(c) }
      }
    }
  }

  private func beginRing(_ c: Call) {
    current = c
    let seconds = min(90, max(0.01, (c.until - now) / 1000))
    c.deadline = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak c, weak self] _ in
      if let self, let c, self.current === c, !c.accepted { self.finish(c, reason: .unanswered) }
    }
  }
  private func ring(_ m: Message) {
    guard let c = Call(m) else {
      if let c = current, !c.accepted {
        // An in-app answer must keep the same CallKit UUID through the SFU
        // join. Ending and reporting it again flashes a second system ring.
        if m["answering"] as? String == c.id { accept(c) }
        else { finish(c, reason: .remoteEnded) }
      }
      return
    }
    guard current == nil, c.until > now, dismissed[c.id] == nil else { return }
    beginRing(c)
    guard PhoneScreen.inFront else { return report(c) }
    // Use iOS notification sound policy (silent switch, notification settings,
    // Focus), never the app's playback/recording session. A VoIP push takes over.
    let t = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self, weak c] _ in
      guard let self, let c, self.current === c, !c.accepted, !c.reported, PhoneScreen.isActive else { return }
      let content = UNMutableNotificationContent()
      content.title = "Stella"; content.sound = .default
      UNUserNotificationCenter.current().add(.init(identifier: Calls.soundID, content: content, trigger: nil))
    }
    t.fireDate = Date(timeIntervalSinceNow: 0.5); ringing = t
  }
  static let soundID = "stella.calls.foreground"
  var playSound: Bool { ringing != nil && PhoneScreen.isActive }
  private func stopSound() {
    guard let ringing else { return }
    ringing.invalidate(); self.ringing = nil
    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [Self.soundID])
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.soundID])
  }

  /// Keep a cold-start answer alive through sign-in and audio activation, and
  /// leave a short window for the server decline/hangup after audio stops.
  private func grace() {
    if backgroundTask == .invalid {
      backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Call signaling") { [weak self] in self?.endGrace() }
    }
    backgroundDeadline?.invalidate()
    backgroundDeadline = Timer.scheduledTimer(withTimeInterval: 22, repeats: false) { [weak self] _ in self?.endGrace() }
  }
  private func endGrace() {
    backgroundDeadline?.invalidate(); backgroundDeadline = nil
    if backgroundTask != .invalid { UIApplication.shared.endBackgroundTask(backgroundTask); backgroundTask = .invalid }
  }
  private func accept(_ c: Call) {
    guard !c.accepted else { return }
    c.accepted = true; stopSound(); grace()
    c.deadline?.invalidate()
    c.deadline = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self, weak c] _ in
      if let self, let c, self.current === c, c.media == nil { self.finish(c, reason: .failed) }
    }
    _ = VoicePeer.shared.handle(["cmd": "voice.close"])
    _ = Speech.shared.handle(["cmd": "tts.stop"])
    Mic.shared.holdForVoice(true)
    App.shared.window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }
  private func finish(_ c: Call, reason: CXCallEndedReason, report: Bool = true) {
    guard current === c else { return }
    current = nil; dismiss(c.id); stopSound(); c.deadline?.invalidate()
    c.media?.close(); c.media = nil
    if report && c.reported { provider.reportCall(with: c.uuid, endedAt: Date(), reason: reason) }
    if c.accepted {
      audio.close()
      // Let CallKit hand back the audio session before warming dictation.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        Mic.shared.holdForVoice(false)
      }
      App.shared.window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
    }
  }
  private func endFromSystem(_ c: Call) {
    grace(); action(c.accepted ? "end" : "decline", c)
    finish(c, reason: .remoteEnded, report: false)
  }
  private func start(_ c: Call) {
    c.reported = true; c.outgoing = true
    let start = CXStartCallAction(call: c.uuid, handle: c.handle)
    request(start, c)
  }
  private func answer(_ c: Call) {
    guard !c.reporting && !c.started && !c.answerRequested else { return }
    c.answerRequested = true
    request(CXAnswerCallAction(call: c.uuid), c)
  }
  private func request(_ a: CXCallAction, _ c: Call) {
    controller.request(CXTransaction(action: a)) { [self] error in
      guard error != nil else { return }
      DispatchQueue.main.async {
        guard self.current === c, !c.started else { return }
        #if targetEnvironment(simulator)
        // CallKit is not present on every simulator runtime.
        c.started = true; self.audio.startWithoutSystemCall()
        #else
        self.action("end", c); self.finish(c, reason: .failed)
        #endif
      }
    }
  }
  func providerDidReset(_ provider: CXProvider) {
    if let c = current, c.reported { endFromSystem(c) }
  }
  func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
    guard let a = action as? CXCallAction, let c = current, a.callUUID == c.uuid else { return }
    // A start/answer that CallKit timed out cannot safely continue capturing.
    if a is CXStartCallAction || a is CXAnswerCallAction || a is CXEndCallAction {
      grace(); self.action(c.accepted ? "end" : "decline", c); finish(c, reason: .failed)
    }
  }
  func provider(_ provider: CXProvider, perform a: CXStartCallAction) {
    guard let c = current, c.uuid == a.callUUID else { return a.fail() }
    provider.reportCall(with: c.uuid, updated: c.update)
    provider.reportOutgoingCall(with: c.uuid, startedConnectingAt: Date())
    prepare(c, a)
  }
  func provider(_ provider: CXProvider, perform a: CXAnswerCallAction) {
    guard let c = current, c.uuid == a.callUUID else { return a.fail() }
    if !c.accepted { accept(c); action("answer", c) }
    prepare(c, a)
  }
  private func prepare(_ c: Call, _ a: CXCallAction) {
    c.started = true
    Mic.shared.afterRelease { [self] in
      guard current === c, audio.configure() else {
        if !a.isComplete { a.fail() }
        if current === c { action("end", c); finish(c, reason: .failed) }
        return
      }
      a.fulfill()
      if c.connected && c.outgoing { provider.reportOutgoingCall(with: c.uuid, connectedAt: Date()) }
      if c.muted { syncMute(c) }
    }
  }
  func provider(_ provider: CXProvider, perform a: CXEndCallAction) {
    if let c = current, c.uuid == a.callUUID { endFromSystem(c) }
    a.fulfill()
  }
  func provider(_ provider: CXProvider, perform a: CXSetMutedCallAction) {
    guard let c = current, c.uuid == a.callUUID else { return a.fail() }
    if c.selfMuteActions.remove(a.uuid) == nil, c.muted != a.isMuted {
      c.muted = a.isMuted; c.media?.mute(c.muted)
      action("mute", c, ["muted": c.muted])
    }
    a.fulfill()
  }
  private func syncMute(_ c: Call) {
    guard c.started, controller.callObserver.calls.first(where: { $0.uuid == c.uuid }) != nil else { return }
    // A rapid mute/unmute can echo the earlier transaction after the next
    // button press. Fulfill it, but never feed it back into the microphone.
    let change = CXSetMutedCallAction(call: c.uuid, muted: c.muted)
    c.selfMuteActions.insert(change.uuid)
    controller.request(CXTransaction(action: change)) { error in
      if error != nil { DispatchQueue.main.async { c.selfMuteActions.remove(change.uuid) } }
    }
  }
  func provider(_ provider: CXProvider, didActivate session: AVAudioSession) {
    audio.activated(session, active: active)
  }
  func provider(_ provider: CXProvider, didDeactivate session: AVAudioSession) { audio.deactivated(session) }

  private func open(_ m: Message, peer: String) {
    guard let candidate = Call(m), current == nil || current?.id == candidate.id else { return PhoneRequests.fail(m, "Call unavailable") }
    let c = current ?? candidate
    let begin = c.peerID == nil && !c.started
    current = c; accept(c)
    c.media?.close(); c.media = nil; c.peerID = peer; c.connected = false
    c.muted = m["muted"] as? Bool == true
    Task { @MainActor in
      let granted = await CallMedia.microphonePermission()
      guard self.current === c, c.peerID == peer else { return PhoneRequests.fail(m, "Call closed") }
      guard granted else {
        self.finish(c, reason: .failed); return PhoneRequests.fail(m, "Microphone denied", code: "denied")
      }
      guard let media = CallMedia(peer, m) else {
        self.finish(c, reason: .failed); return PhoneRequests.fail(m, "Call unavailable")
      }
      c.media = media; c.deadline?.invalidate()
      media.mute(c.muted)
      media.onConnected = { [weak self, weak c] in
        guard let self, let c, self.current === c, !c.connected else { return }
        c.connected = true
        if c.outgoing && c.started { self.provider.reportOutgoingCall(with: c.uuid, connectedAt: Date()) }
        self.endGrace()
      }
      self.audio.bind(peer)
      if begin && !c.started {
        #if STELLA_DEV && targetEnvironment(simulator)
        // The simulator has no InCallService. callservicesd automatically
        // ends even successful transactions (disconnect reason 55).
        if CallFixtures.enabled && !c.reported {
          self.audio.startWithoutSystemCall(); PhoneRequests.reply(m, nil); return
        }
        #endif
        if c.reported { self.answer(c) }
        else if m["answering"] as? Bool == true { self.report(c) }
        else { self.start(c) }
      }
      PhoneRequests.reply(m, nil)
    }
  }

  #if STELLA_DEV
  func debug(_ query: [String: String]) {
    let write: ([Message]) -> Void = { [self] rows in
      var stats: Message = ["at": now, "registered": ready, "active": active,
        "systemCall": current?.reported == true, "systemStarted": current?.started == true,
        "audioActive": RTCAudioSession.sharedInstance().isAudioEnabled,
        "connected": current?.connected == true, "muted": current?.muted == true,
        "background": !PhoneScreen.inFront, "stats": rows,
        "cpuMs": Memory.cpuMs(), "rssMB": Memory.residentMB(), "thermal": ProcessInfo.processInfo.thermalState.rawValue]
      // Only the allowlist digest ever leaves this development diagnostic.
      if query["pin"] == "1", ready, Push.apsEnvironment() == "development", let voip, let apns,
         let pair = try? JSONSerialization.data(withJSONObject: [voip, apns]) {
        stats["devicePin"] = SHA256.hash(data: pair).map { String(format: "%02x", $0) }.joined()
      }
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("rtc.json")
      if let data = try? JSONSerialization.data(withJSONObject: stats) { try? data.write(to: file, options: .atomic) }
    }
    #if targetEnvironment(simulator)
    if CallFixtures.enabled {
      if let orientation = query["orientation"] {
        PhoneScreen.scene?.requestGeometryUpdate(.iOS(interfaceOrientations: orientation == "portrait" ? .portrait : .landscapeRight))
      }
      if let id = query["ring"], let conversation = query["conversation"], let device = registration["deviceId"] {
        incoming(["kind": "social-ring", "callId": id, "conversationId": conversation, "title": "Call Bot 1", "until": now + 45_000, "deviceId": device]) {}
      }
      if let c = current {
        if query["answer"] != nil { answer(c) }
        if query["end"] != nil { request(CXEndCallAction(call: c.uuid), c) }
        if query["drop"] != nil { c.media?.drop() }
      }
    }
    #endif
    if let media = current?.media { media.stats(write) } else { write([]) }
  }
  #endif
  func handle(_ m: Message) -> Bool {
    guard let command = m["cmd"] as? String, command.hasPrefix("rtc.") else { return false }
    let peer = m["peer"] as? String ?? ""
    switch command {
    case "rtc.init": PhoneRequests.reply(m, ["version": 1])
    case "rtc.register": register(m)
    case "rtc.ring": ring(m)
    case "rtc.open": open(m, peer: peer)
    case "rtc.close":
      if let c = current, c.id == m["callId"] as? String, c.peerID == nil || c.peerID == peer {
        finish(c, reason: .remoteEnded)
      }
    default:
      guard let c = current, c.peerID == peer, let media = c.media else { PhoneRequests.fail(m, "Call closed"); return true }
      switch command {
      case "rtc.audio":
        let muted = m["muted"] as? Bool == true
        if muted != c.muted { c.muted = muted; syncMute(c) }
        media.mute(muted, deafened: m["deafened"] as? Bool == true)
      case "rtc.route": audio.select(m["route"] as? String ?? "")
      default: media.handle(command, m)
      }
    }
    return true
  }
}