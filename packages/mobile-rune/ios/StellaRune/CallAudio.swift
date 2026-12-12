import AVFoundation
import WebRTC
import UIKit

/// CallKit owns activation; libwebrtc owns VoiceProcessingIO. In particular,
/// negotiating an audio track before didActivate must NOT start the audio unit.
final class CallAudio {
  private var rtc: RTCAudioSession { .sharedInstance() }
  private let session = AVAudioSession.sharedInstance()
  private var peer: String?
  private var selected: String?
  private var last = ""
  private var interrupted = false, activated = false
  private var receiver: Bool { UIDevice.current.userInterfaceIdiom == .phone }
  private var bluetooth: AVAudioSessionPortDescription? {
    session.availableInputs?.first { $0.portType == .bluetoothHFP || $0.portType == .bluetoothLE }
  }

  init() {
    rtc.useManualAudio = true; rtc.isAudioEnabled = false
    let nc = NotificationCenter.default
    nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.routes() }
    nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
      guard let self, self.peer != nil, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
      self.interrupted = raw == AVAudioSession.InterruptionType.began.rawValue
      self.update()
    }
    nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.peer != nil else { return }
      self.rtc.isAudioEnabled = false
      _ = self.configure(); self.update()
    }
  }
  func configure() -> Bool {
    let cfg = RTCAudioSessionConfiguration.webRTC()
    cfg.category = AVAudioSession.Category.playAndRecord.rawValue
    cfg.mode = AVAudioSession.Mode.voiceChat.rawValue
    cfg.categoryOptions = [.allowBluetoothHFP]
    RTCAudioSessionConfiguration.setWebRTC(cfg)
    rtc.lockForConfiguration(); defer { rtc.unlockForConfiguration() }
    do {
      try rtc.setCategory(.playAndRecord, mode: .voiceChat, options: cfg.categoryOptions)
      return true
    } catch { return false }
  }
  func bind(_ id: String) {
    last = ""; peer = id; update()
  }
  func activated(_ session: AVAudioSession, active: Bool) {
    rtc.audioSessionDidActivate(session)
    activated = active; interrupted = false; update()
  }
  func deactivated(_ session: AVAudioSession) {
    activated = false; update(); rtc.audioSessionDidDeactivate(session)
  }
  #if targetEnvironment(simulator)
  func startWithoutSystemCall() {
    activated = configure(); update()
  }
  #endif
  func close() {
    peer = nil; selected = nil; activated = false; interrupted = false
    rtc.isAudioEnabled = false
    UIDevice.current.isProximityMonitoringEnabled = false
  }
  private func update() {
    rtc.isAudioEnabled = activated && !interrupted && peer != nil
    if rtc.isAudioEnabled, let selected { select(selected) } else { routes() }
  }
  func select(_ route: String) {
    selected = route
    guard activated else { return }
    rtc.lockForConfiguration()
    do {
      if route == "speaker" {
        try rtc.overrideOutputAudioPort(.speaker)
      } else {
        try rtc.overrideOutputAudioPort(.none)
        if route == "bluetooth", let input = bluetooth { try rtc.setPreferredInput(input) }
        if route == "earpiece", let input = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
          try rtc.setPreferredInput(input)
        }
      }
    } catch { selected = nil }
    rtc.unlockForConfiguration()
    routes()
  }
  private func routes() {
    guard let peer else { return }
    let output = session.currentRoute.outputs.first?.portType
    let bt = output == .bluetoothHFP || output == .bluetoothLE || output == .bluetoothA2DP
    let route = bt ? "bluetooth" : (output == .builtInSpeaker || !receiver ? "speaker" : "earpiece")
    var routes = receiver ? ["earpiece", "speaker"] : ["speaker"]
    if bt || bluetooth != nil { routes.append("bluetooth") }
    UIDevice.current.isProximityMonitoringEnabled = activated && !interrupted && output == .builtInReceiver
    let key = route + routes.joined()
    if key != last {
      last = key
      PhoneRequests.event("rtc", ["kind": "routes", "peer": peer, "route": route, "routes": routes])
    }
  }
}