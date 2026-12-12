import AVFoundation
import UIKit
import WebRTC

/// A capture source per local camera track. Stopping capture is separate from
/// retiring its SFU transceiver, so pausing and switching lenses keep the mid.
final class CallCamera {
  let track: RTCVideoTrack
  private let source: RTCVideoSource
  private var capturer: RTCCameraVideoCapturer?
  private(set) var front = true
  private var generation = 0
  #if STELLA_DEV && targetEnvironment(simulator)
  private var fixture: CallFixtureCamera?
  #endif

  init(_ factory: RTCPeerConnectionFactory) {
    source = factory.videoSource()
    source.adaptOutputFormat(toWidth: 640, height: 360, fps: 20)
    track = factory.videoTrack(with: source, trackId: UUID().uuidString)
    track.isEnabled = false
  }

  func stop() {
    generation += 1
    track.isEnabled = false
    capturer?.stopCapture(); capturer = nil
    #if STELLA_DEV && targetEnvironment(simulator)
    fixture = nil
    #endif
  }

  @MainActor func start(front: Bool) async throws {
    if track.isEnabled && front == self.front { return }
    stop()
    let request = generation
    self.front = front
    #if STELLA_DEV && targetEnvironment(simulator)
    if CallFixtures.enabled {
      fixture = CallFixtureCamera(source, front: front); track.isEnabled = true; return
    }
    #endif
    guard await AVCaptureDevice.requestAccess(for: .video) else { throw CallMedia.Failure.denied }
    guard generation == request, PhoneScreen.inFront else { throw CallMedia.Failure.closed }
    guard let device = RTCCameraVideoCapturer.captureDevices().first(where: { $0.position == (front ? .front : .back) }) else {
      throw CallMedia.Failure.unavailable
    }
    let capture = RTCCameraVideoCapturer(delegate: source)
    capture.captureSession.automaticallyConfiguresApplicationAudioSession = false
    func score(_ format: AVCaptureDevice.Format) -> Int {
      let d = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
      let native = CMFormatDescriptionGetMediaSubType(format.formatDescription) == capture.preferredOutputPixelFormat()
      return abs(Int(d.width) - 640) + abs(Int(d.height) - 360) + (native ? 0 : 1)
    }
    let formats = RTCCameraVideoCapturer.supportedFormats(for: device).filter {
      $0.videoSupportedFrameRateRanges.contains { $0.minFrameRate <= 20 && $0.maxFrameRate >= 20 }
    }
    guard let format = formats.min(by: { score($0) < score($1) }) else { throw CallMedia.Failure.unavailable }
    capturer = capture
    do { try await capture.startCapture(with: device, format: format, fps: 20) }
    catch {
      if generation == request { stop() }
      throw error
    }
    guard generation == request else { throw CallMedia.Failure.closed }
    track.isEnabled = true
  }
}

/// Only video lives in UIKit; Rune supplies the point rects, controls and names.
/// Keep the rounded clipping mask fixed while zooming and panning a desktop feed.
final class CallTile: UIScrollView, UIScrollViewDelegate {
  private let surface = RTCMTLVideoView(frame: .zero)
  private var track: RTCVideoTrack?
  private let onTap: () -> Void
  private var share = false

  init(onTap: @escaping () -> Void) {
    self.onTap = onTap
    super.init(frame: .zero)
    clipsToBounds = true; backgroundColor = .black; layer.cornerRadius = 16
    delegate = self; contentInsetAdjustmentBehavior = .never
    showsVerticalScrollIndicator = false; showsHorizontalScrollIndicator = false
    scrollsToTop = false; bounces = false
    surface.isUserInteractionEnabled = false; addSubview(surface)
    addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tap)))
  }
  required init?(coder: NSCoder) { fatalError() }
  @objc private func tap() { onTap() }
  func viewForZooming(in scrollView: UIScrollView) -> UIView? { share ? surface : nil }

  func place(_ track: RTCVideoTrack, _ rect: CGRect, share: Bool, mirror: Bool) {
    if self.share != share || frame.size != rect.size || self.track?.trackId != track.trackId {
      zoomScale = 1; contentOffset = .zero
      self.share = share
      isScrollEnabled = share; maximumZoomScale = share ? 6 : 1
      surface.transform = .identity
      surface.frame = CGRect(origin: .zero, size: rect.size); contentSize = rect.size
      surface.videoContentMode = share ? .scaleAspectFit : .scaleAspectFill
    }
    frame = rect
    if !share { surface.transform = mirror ? CGAffineTransform(scaleX: -1, y: 1) : .identity }
    if self.track?.trackId != track.trackId {
      self.track?.remove(surface); self.track = track; track.add(surface)
    }
  }
  func detach() {
    track?.remove(surface); track = nil
    surface.isEnabled = false
    removeFromSuperview()
  }
}