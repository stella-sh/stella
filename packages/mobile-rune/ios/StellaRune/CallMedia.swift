import AVFoundation
import UIKit
import WebRTC

/// A single Unified Plan peer to the Realtime SFU. The controller serializes
/// renegotiations; continuations check this peer is still live after every hop.
final class CallMedia: NSObject, RTCPeerConnectionDelegate {
  enum Failure: Error { case closed, unavailable, denied }
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(),
                                    decoderFactory: RTCDefaultVideoDecoderFactory(),
                                    audioDevice: CallFixtures.audio)
  }()
  private let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
  private let peer: String
  private var pc: RTCPeerConnection!
  private let microphone: RTCAudioTrack
  private var mic: RTCRtpTransceiver?
  private var video: RTCRtpTransceiver?
  private var camera: CallCamera?
  private var deafened: Bool
  private var closed = false
  private var layout: [Calls.Message] = []
  private var tiles: [String: CallTile] = [:]
  var onConnected: (() -> Void)?

  static func microphonePermission() async -> Bool {
    if CallFixtures.enabled { return true }
    return await AVAudioApplication.requestRecordPermission()
  }

  init?(_ peer: String, _ m: Calls.Message) {
    self.peer = peer
    deafened = m["deafened"] as? Bool == true
    microphone = Self.factory.audioTrack(withTrackId: UUID().uuidString)
    microphone.isEnabled = m["muted"] as? Bool != true
    super.init()
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan; config.bundlePolicy = .maxBundle
    config.continualGatheringPolicy = .gatherContinually
    config.iceServers = (m["iceServers"] as? [Calls.Message] ?? []).compactMap { server in
      guard let urls = server["urls"] as? [String], !urls.isEmpty else { return nil }
      return RTCIceServer(urlStrings: urls, username: server["username"] as? String, credential: server["credential"] as? String)
    }
    pc = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self)
    guard pc != nil, let transceiver = send(microphone) else { pc?.close(); return nil }
    mic = transceiver
  }

  private func send(_ track: RTCMediaStreamTrack) -> RTCRtpTransceiver? {
    let options = RTCRtpTransceiverInit()
    options.direction = .sendOnly; options.streamIds = [track.trackId]
    return pc.addTransceiver(with: track, init: options)
  }
  func mute(_ muted: Bool, deafened: Bool? = nil) {
    if let deafened { self.deafened = deafened; applyDeafen() }
    microphone.isEnabled = !muted && !self.deafened
  }
  private func applyDeafen() {
    for receiver in pc.receivers {
      if let track = receiver.track as? RTCAudioTrack { track.isEnabled = !deafened }
    }
  }
  func close() {
    guard !closed else { return }
    closed = true; microphone.isEnabled = false
    camera?.stop(); camera = nil
    for tile in tiles.values { tile.detach() }; tiles.removeAll()
    pc.delegate = nil; pc.close()
  }
  func visibility(_ visible: Bool) {
    // Never keep capturing or submitting Metal commands off screen. The JS
    // controller decides whether to re-open the camera on resume.
    if !visible { camera?.stop() }
    render(visible)
  }
  private func render(_ visible: Bool = PhoneScreen.inFront) {
    guard !closed else { return }
    var kept = Set<String>()
    if visible, !layout.isEmpty, let rune = App.shared.rune {
      var streams: [String: RTCVideoTrack] = [:]
      for t in pc.transceivers where !t.isStopped && t.direction != .sendOnly {
        if let track = t.receiver.track as? RTCVideoTrack { streams[t.mid] = track }
      }
      if let camera, camera.track.isEnabled { streams["self"] = camera.track }
      for box in layout {
        guard let mid = box["mid"] as? String, let track = streams[mid],
              let x = box["x"] as? Double, let y = box["y"] as? Double,
              let w = box["width"] as? Double, let h = box["height"] as? Double, w > 0, h > 0 else { continue }
        let tile = tiles[mid] ?? CallTile { [weak self] in self?.emit(["kind": "tap", "mid": mid]) }
        if tile.superview == nil { rune.addSubview(tile) }
        tile.place(track, CGRect(x: x, y: y, width: w, height: h),
                   share: box["share"] as? Bool == true, mirror: mid == "self" && camera?.front == true)
        tiles[mid] = tile; kept.insert(mid)
      }
    }
    for key in tiles.keys where !kept.contains(key) { tiles.removeValue(forKey: key)?.detach() }
  }
  private func emit(_ fields: Calls.Message) {
    guard !closed else { return }
    var event = fields; event["peer"] = peer; PhoneRequests.event("rtc", event)
  }
  private func check() throws { if closed { throw Failure.closed } }

  func handle(_ command: String, _ m: Calls.Message) {
    if command == "rtc.tiles" {
      layout = m["tiles"] as? [Calls.Message] ?? []; render(); return
    }
    Task { @MainActor in
      do {
        try self.check()
        let value = try await self.negotiate(command, m)
        try self.check()
        PhoneRequests.reply(m, value)
      } catch Failure.denied { PhoneRequests.fail(m, "Camera denied", code: "denied") }
      catch {
        // Errors from WebRTC may contain the SDP. Never send it to diagnostics.
        PhoneRequests.fail(m, self.closed ? "Call closed" : "Media operation failed")
      }
    }
  }

  @MainActor private func negotiate(_ command: String, _ m: Calls.Message) async throws -> Calls.Message? {
    let sdp = m["sdp"] as? String ?? ""
    switch command {
    case "rtc.camera":
      if m["on"] as? Bool == true {
        if camera == nil { camera = CallCamera(Self.factory) }
        try await camera?.start(front: m["front"] as? Bool != false)
      } else { camera?.stop() }
      render(); return nil
    case "rtc.answer":
      try await pc.setRemoteDescription(.init(type: .answer, sdp: sdp))
      try check(); applyDeafen(); render(); return nil
    case "rtc.respond":
      try await pc.setRemoteDescription(.init(type: .offer, sdp: sdp))
      try check(); applyDeafen()
      let answer = try await pc.answer(for: constraints)
      try check(); try await pc.setLocalDescription(answer)
      try check(); render()
      return ["sdp": answer.sdp]
    case "rtc.offer", "rtc.retire":
      var offered: RTCRtpTransceiver?
      if command == "rtc.retire" {
        let mids = Set(m["mids"] as? [String] ?? [])
        if let video, mids.contains(video.mid) { camera?.stop(); camera = nil; self.video = nil }
        for t in pc.transceivers where mids.contains(t.mid) { t.stopInternal() }
        render()
      } else if m["media"] as? String == "camera" {
        guard let camera, camera.track.isEnabled else { throw Failure.unavailable }
        if video == nil { video = send(camera.track) }
        offered = video
      } else { offered = mic }
      let offer = try await pc.offer(for: constraints)
      try check(); try await pc.setLocalDescription(offer)
      var result: Calls.Message = ["sdp": offer.sdp]
      if command == "rtc.offer" {
        guard let offered, !offered.mid.isEmpty else { throw Failure.unavailable }
        result["mid"] = offered.mid
      }
      return result
    default: throw Failure.unavailable
    }
  }

  func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCPeerConnectionState) {
    let status: String
    switch state {
    case .connecting: status = "connecting"
    case .connected: status = "connected"
    case .disconnected: status = "disconnected"
    case .failed: status = "failed"
    case .closed: status = "closed"
    default: return
    }
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.closed else { return }
      if state == .connected { self.onConnected?() }
      self.emit(["kind": "connection", "state": status])
    }
  }
  func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCSignalingState) {}
  func peerConnection(_ pc: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ pc: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {}
  func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceConnectionState) {}
  func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceGatheringState) {}
  func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  func peerConnection(_ pc: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ pc: RTCPeerConnection, didOpen channel: RTCDataChannel) {}

  #if STELLA_DEV
  #if targetEnvironment(simulator)
  func drop() {
    pc.close()
    emit(["kind": "connection", "state": "failed"])
  }
  #endif
  /// Aggregate quality and layer counters only. No addresses, IDs or SDP.
  func stats(_ done: @escaping ([Calls.Message]) -> Void) {
    let keys = Set(["kind", "frameWidth", "frameHeight", "framesPerSecond", "framesEncoded", "framesDecoded", "framesDropped", "totalDecodeTime", "bytesSent", "bytesReceived", "packetsLost", "packetsReceived", "currentRoundTripTime", "totalAudioEnergy", "concealedSamples", "totalSamplesReceived", "audioLevel", "mimeType", "tlsVersion", "dtlsRole", "dtlsCipher", "srtpCipher"])
    pc.statistics { report in
      let rows: [Calls.Message] = report.statistics.values.compactMap { stat in
        guard ["inbound-rtp", "outbound-rtp", "media-source", "codec", "candidate-pair", "transport"].contains(stat.type) else { return nil }
        var row: Calls.Message = stat.values.filter { keys.contains($0.key) }
        guard !row.isEmpty else { return nil }
        row["type"] = stat.type; return row
      }
      DispatchQueue.main.async { done(rows) }
    }
  }
  #endif
}