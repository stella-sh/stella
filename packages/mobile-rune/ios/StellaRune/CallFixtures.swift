import Foundation
import WebRTC

enum CallFixtures {
  #if STELLA_DEV && targetEnvironment(simulator)
  static let enabled = App.launchSettings["STELLA_RTC_FIXTURES"] == "1"
  static var audio: RTCAudioDevice? { enabled ? CallFixtureAudio() : nil }
  #else
  static let enabled = false
  static var audio: RTCAudioDevice? { nil }
  #endif
}

#if STELLA_DEV && targetEnvironment(simulator)
import AVFoundation

/// Simulator-only development input. Sends a pulsed 440 Hz tone through the
/// actual ADM and pulls remote audio into a null sink, never opening a Mac mic.
private final class CallFixtureAudio: NSObject, RTCAudioDevice {
  let deviceInputSampleRate = 48_000.0, deviceOutputSampleRate = 48_000.0
  let inputIOBufferDuration = 0.01, outputIOBufferDuration = 0.01
  let inputNumberOfChannels = 1, outputNumberOfChannels = 1
  let inputLatency = 0.0, outputLatency = 0.0
  let isRecordingInitialized = true, isPlayoutInitialized = true
  private var recording = false, playing = false
  private var device: RTCAudioDeviceDelegate?
  private let lock = NSLock()
  private var thread: Thread?
  var isInitialized: Bool { device != nil }
  var isPlaying: Bool { lock.withLock { playing } }
  var isRecording: Bool { lock.withLock { recording } }
  func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
    device = delegate
    let worker = Thread { [weak self] in
      var samples = [Int16](repeating: 0, count: 480)
      let wave = (0..<2400).map { Int16(5000 * sin(Double($0) * 440 * 2 * .pi / 48000)) }
      var tick = 0
      var at = CACurrentMediaTime()
      while !Thread.current.isCancelled {
        var flags = AudioUnitRenderActionFlags(), stamp = AudioTimeStamp()
        stamp.mSampleTime = Double(tick * 480); stamp.mFlags = .sampleTimeValid
        samples.withUnsafeMutableBytes { raw in
          var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 960, mData: raw.baseAddress))
          if self?.isPlaying == true { _ = delegate.getPlayoutData(&flags, &stamp, 0, 480, &list) }
          if self?.isRecording == true {
            let pcm = raw.bindMemory(to: Int16.self)
            for i in 0..<480 { pcm[i] = tick % 100 < 65 ? wave[(tick % 5) * 480 + i] : 0 }
            _ = delegate.deliverRecordedData(&flags, &stamp, 1, 480, &list, nil, nil)
          }
        }
        tick += 1; at = max(at + 0.01, CACurrentMediaTime())
        Thread.sleep(forTimeInterval: max(0, at - CACurrentMediaTime()))
      }
    }
    thread = worker; worker.start(); return true
  }
  func terminateDevice() -> Bool { thread?.cancel(); thread = nil; device = nil; return true }
  func initializeRecording() -> Bool { true }
  func initializePlayout() -> Bool { true }
  func startPlayout() -> Bool { lock.withLock { playing = true }; return true }
  func stopPlayout() -> Bool { lock.withLock { playing = false }; return true }
  func startRecording() -> Bool { lock.withLock { recording = true }; return true }
  func stopRecording() -> Bool { lock.withLock { recording = false }; return true }
}

/// A moving color chart, different for each lens, at 640x360 and 20 fps.
final class CallFixtureCamera {
  private let timer: Timer
  init(_ source: RTCVideoSource, front: Bool) {
    let capturer = RTCVideoCapturer(delegate: source)
    var index = 0
    timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
      var image: CVPixelBuffer?
      CVPixelBufferCreate(nil, 640, 360, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &image)
      guard let image else { return }
      CVPixelBufferLockBaseAddress(image, [])
      let colors: [UInt32] = [0xff37569a, 0xff5b7fbc, 0xff8fbeda, 0xfffad594, 0xffee8d64, 0xffb75972, 0xff772547, 0xff302947]
      if let p = CVPixelBufferGetBaseAddress(image) {
        let stride = CVPixelBufferGetBytesPerRow(image)
        let row = p.assumingMemoryBound(to: UInt32.self)
        for x in 0..<640 { row[x] = abs(x - index) < 10 ? 0xffffffff : colors[(x / 80 + (front ? 0 : 4)) % 8] }
        for y in 1..<360 { memcpy(p.advanced(by: stride * y), p, 640 * 4) }
      }
      index = (index + 8) % 640
      CVPixelBufferUnlockBaseAddress(image, [])
      let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: image), rotation: ._0, timeStampNs: Int64(CACurrentMediaTime() * 1e9))
      source.capturer(capturer, didCapture: frame)
    }
  }
  deinit { timer.invalidate() }
}
#endif