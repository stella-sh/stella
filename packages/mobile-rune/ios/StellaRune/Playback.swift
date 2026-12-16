import AVFoundation
import AVKit
import MediaPlayer
import UIKit

/// Every `<audio>` element on the phone plays here, driven straight from the JS
/// (js/audio-host.ts: `{cmd:"playback", op, n, …}`), so Music, the media tab, chat's voice tiles and
/// a View's audio all behave alike, and keep working while the engine draws nothing:
///
/// - they keep playing with the app in the background or the phone locked (UIBackgroundModes
///   audio, and the session in `.playback` without mixing, which also makes Stella the app the
///   lock screen's controls belong to);
/// - the lock screen, Control Center, headphones and the car show the clip (`nowPlaying` prop:
///   title, artist, album, artwork; else the file's name) and play, pause, seek and skip it —
///   ±15 s, or next/previous when the UI wired them (`playback.actions` from
///   desktop-rune/ui/shell/media-session.ts, phone version in js/replace);
/// - a call or another app's sound pauses it, and it resumes when iOS says it should unless it was
///   paused or its headphones went meanwhile; unplugged headphones pause it; dictation, a reply read
///   aloud and live voice pause it, and it won't play over a recording or a call.
///
/// Every `<video>` plays here too (`{cmd:"video", …}`, on binaries that set `appVideo` in the JS's
/// env), with the same transport, session, lock screen and one-at-a-time rules: its pictures go to
/// the element's surface in the engine as the CVPixelBuffers AVPlayerItemVideoOutput hands out
/// (`sme_video_pixel_buffer`, no copy), pulled on a display link while a video moves. The video
/// that last started is also on a player layer behind the app, so leaving Stella while it plays
/// carries it on in Picture in Picture; the PiP window's restore asks the JS to open it again
/// (`phone.media {kind: "pip"|"restore"}`).
///
/// One clip plays at a time except Music's two decks during a handoff. The JS hears
/// `phone.media` events: `state` (the player's state, when
/// it changes and every half second while it plays), `ended`, `next`, `previous`, and `play` /
/// `pause` when something outside the app (the lock screen, a call) changed it. Main thread.
final class Playback: NSObject, AVPictureInPictureControllerDelegate {
  static let shared = Playback()

  private final class Item {
    var n: Int
    var target: String?
    let src: String
    let player: AVPlayer
    /// A `<video>`'s: its pictures go to node `n`'s surface as player `owner`.
    let output: AVPlayerItemVideoOutput?
    let owner: UInt64
    var video: Bool { output != nil }
    var musicDeck = false
    var looping = false
    var now: [String: Any]?
    var observers: [NSKeyValueObservation] = []
    var tokens: [NSObjectProtocol] = []
    var timeObserver: Any?
    /// Counts releases, so a release's delayed stop doesn't act on a later one (or on an adoption).
    var releaseGen = 0
    var released = false
    var error: String?
    /// Playing as far as the person is concerned: set by play, cleared by any pause.
    var wants = false
    /// It has played: it holds the audio session (and the lock screen) from then on.
    var acquired = false
    init(n: Int, target: String?, src: String, player: AVPlayer, output: AVPlayerItemVideoOutput? = nil) {
      self.n = n
      self.target = target
      self.src = src
      self.player = player
      self.output = output
      Item.owners += 1
      self.owner = Item.owners
    }
    static var owners: UInt64 = 0
    /// The video output maps host time to the same timeline we draw in `pull()`.
    /// Reading AVPlayer.currentTime while AVFoundation drains a paused decoder can
    /// block the main thread across multiple frames of the pager's spring.
    var playbackTime: CMTime {
      if let output {
        let t = output.itemTime(forHostTime: CACurrentMediaTime())
        if t.isNumeric { return t }
      }
      return player.currentTime()
    }
    var advancing: Bool { player.timeControlStatus == .playing }
  }

  private var items: [Int: Item] = [:]
  /// The clip the system's controls show and act on: the one that last started.
  private weak var currentRef: Item?
  private var current: Item? { currentRef }
  /// What the UI lets the system's controls do per element (`playback.actions`).
  private var actions: [String: (next: Bool, previous: Bool)] = [:]
  /// Clips a call or another app's sound paused, to resume when iOS says to.
  private var interrupted: Set<ObjectIdentifier> = []
  private var commandsReady = false
  private var artworkKey: String?
  /// Keeps the app running a little after a clip ends in the background, so the UI can start the
  /// next one (Music) before iOS suspends it.
  private var gap: UIBackgroundTaskIdentifier = .invalid
  private static let releaseGrace: TimeInterval = 1.5
  private static let gapSeconds: TimeInterval = 25
  private static let skip: Double = 15

  // Video: the display link that pulls pictures while one moves (or just loaded or sought).
  private var link: CADisplayLink?
  private var pullUntil: CFTimeInterval = 0
  // Picture in Picture: a player layer behind the app showing the video that last started.
  private var pipHost: UIView?
  private var pipLayer: AVPlayerLayer?
  private var pip: AVPictureInPictureController?
  private weak var pipItem: Item?
  private var pipPossible: NSKeyValueObservation?
  /** Picture in Picture is on its way up (will-start came, did-start or a failure not yet). */
  private var pipStarting = false

  private override init() {
    super.init()
    let nc = NotificationCenter.default
    nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      // A layer pauses its player when the app leaves; a video not going to Picture in Picture
      // keeps its sound in the background without one.
      guard let self, self.pip?.isPictureInPictureActive != true, !self.pipStarting else { return }
      self.pipLayer?.player = nil
    }
    nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, let item = self.pipItem, !item.released else { return }
      self.pipLayer?.player = item.player
      self.pullFor(0.5)
    }
    nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
      self?.interruption(n)
    }
    nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
      guard let self, (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
      // Headphones or a car went away: stop rather than play out loud, now or after a call.
      for item in self.items.values where item.wants || item.advancing || self.interrupted.contains(ObjectIdentifier(item)) {
        self.pause(item)
        self.event("pause", item)
      }
      self.interrupted.removeAll()
    }
  }

  /// A clip has played and is still loaded: the session stays Stella's, so the lock screen can
  /// resume it, and the idle microphone doesn't take the session over or hand it back.
  var holdsSession: Bool { items.values.contains { $0.acquired && !$0.released } }

  /// Dictation, a reply read aloud or a live call is starting.
  func pauseAll() {
    for item in items.values where item.wants || item.advancing || interrupted.contains(ObjectIdentifier(item)) {
      pause(item)
      event("pause", item)
    }
    interrupted.removeAll()
  }

  func handle(_ m: [String: Any]) -> Bool {
    switch m["cmd"] as? String {
    case "playback.actions":
      if let target = m["target"] as? String {
        let next = m["next"] as? Bool ?? false
        let previous = m["previous"] as? Bool ?? false
        if next || previous { actions[target] = (next, previous) } else { actions.removeValue(forKey: target) }
        if let c = current, c.target == target { refreshCommands() }
      }
      return true
    case "playback":
      command(m, video: false)
      return true
    case "video":
      command(m, video: true)
      return true
    default:
      return false
    }
  }

  private func command(_ m: [String: Any], video: Bool) {
    let op = m["op"] as? String ?? ""
    if op == "reset" {
      for item in Array(items.values) where item.video == video { stop(item) }
      return
    }
    guard let n = (m["n"] as? NSNumber)?.intValue else { return }
    switch op {
    case "load": load(n, m, video: video)
    case "update":
      guard let item = items[n] else { return }
      apply(item, m)
    case "play": items[n].map(play)
    case "pause":
      guard let item = items[n] else { return }
      // After an interruption the shared controls mirror the pause back for both
      // decks. That is not a request to cancel iOS's eventual automatic resume.
      if !item.musicDeck || !interrupted.contains(ObjectIdentifier(item)) { pause(item) }
      report(item)
    case "seek":
      guard let item = items[n] else { return }
      seek(item, to: (m["time"] as? NSNumber)?.doubleValue ?? 0)
    case "pip":
      // Picture in Picture now, from a button in the app.
      guard let item = items[n], item.video else { return }
      pipAttach(item)
      if m["on"] as? Bool == false { pip?.stopPictureInPicture() } else { pip?.startPictureInPicture() }
    case "release":
      guard let item = items[n], !item.released else { return }
      // Music owns the handoff: a retired deck must not linger or be adopted by a replay.
      if item.musicDeck { stop(item); return }
      item.released = true
      item.releaseGen += 1
      let gen = item.releaseGen
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.releaseGrace) { [weak self, weak item] in
        guard let self, let item, item.released, item.releaseGen == gen else { return }
        self.stop(item)
      }
    default: break
    }
  }

  private func load(_ n: Int, _ m: [String: Any], video: Bool) {
    guard let src = m["src"] as? String, let url = Self.url(src) else { return }
    if let old = items[n] { stop(old) }
    let musicDeck = !video && m["musicDeck"] as? Bool == true
    // The same clip's element came back (a remount): it keeps its player, and keeps playing.
    if !musicDeck, let kept = items.values.first(where: { $0.released && $0.src == src && $0.video == video }) {
      items.removeValue(forKey: kept.n)
      if kept.video && kept.n != n {
        sme_video_clear(UInt32(kept.n), kept.owner)
        sme_video_claim(UInt32(n), kept.owner)
      }
      kept.n = n
      kept.released = false
      kept.releaseGen += 1
      items[n] = kept
      apply(kept, m)
      report(kept)
      if kept.video { pullFor(1) }
      return
    }
    let asset = AVURLAsset(url: url)
    let playerItem = AVPlayerItem(asset: asset)
    var output: AVPlayerItemVideoOutput?
    if video {
      let out = AVPlayerItemVideoOutput(pixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
        kCVPixelBufferMetalCompatibilityKey as String: true,
      ])
      playerItem.add(out)
      output = out
      Self.upright(playerItem, asset)
    }
    let player = AVPlayer(playerItem: playerItem)
    player.automaticallyWaitsToMinimizeStalling = true
    let item = Item(n: n, target: nil, src: src, player: player, output: output)
    item.musicDeck = musicDeck
    items[n] = item
    if video { sme_video_claim(UInt32(n), item.owner) }
    apply(item, m)
    observe(item)
    if m["autoplay"] as? Bool == true { play(item) }
    report(item)
  }

  /// A portrait recording's frames come out of the video output as stored (on their side): the
  /// track's own composition turns them upright, as its player layer would.
  private static func upright(_ playerItem: AVPlayerItem, _ asset: AVURLAsset) {
    Task { @MainActor in
      guard let track = try? await asset.loadTracks(withMediaType: .video).first,
            let transform = try? await track.load(.preferredTransform), !transform.isIdentity,
            let composition = try? await AVVideoComposition.videoComposition(withPropertiesOf: asset) else { return }
      playerItem.videoComposition = composition
    }
  }

  private func apply(_ item: Item, _ m: [String: Any]) {
    let target = m["target"] as? String
    let retarget = target != item.target
    item.target = target
    item.player.isMuted = m["muted"] as? Bool ?? false
    item.player.volume = (m["volume"] as? NSNumber)?.floatValue ?? 1
    item.looping = m["loop"] as? Bool ?? false
    let now = m["now"] as? [String: Any]
    let changed = (now as NSDictionary?) != (item.now as NSDictionary?)
    item.now = now
    if item === current {
      if changed { nowPlaying(item) }
      if retarget { refreshCommands() }
    }
  }

  private func observe(_ item: Item) {
    item.observers.append(item.player.observe(\.timeControlStatus, options: [.new]) { [weak self, weak item] _, _ in
      DispatchQueue.main.async {
        guard let self, let item else { return }
        if item.video { self.pullFor(0.5) }
        self.reconcile(item)
        self.report(item)
        if item === self.current { self.nowPlaying(item) }
      }
    })
    if let playerItem = item.player.currentItem {
      item.observers.append(playerItem.observe(\.status, options: [.new]) { [weak self, weak item] p, _ in
        DispatchQueue.main.async {
          guard let self, let item else { return }
          if p.status == .failed { item.error = p.error?.localizedDescription ?? (item.video ? "This video can't be played." : "This audio can't be played.") }
          // A video that isn't playing shows the picture where it stands: a seek there decodes it.
          if p.status == .readyToPlay, item.video, !item.wants {
            item.player.seek(to: item.player.currentTime(), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
              DispatchQueue.main.async { self?.pullFor(1) }
            }
          }
          self.report(item)
          if item === self.current { self.nowPlaying(item) }
        }
      })
      item.observers.append(playerItem.observe(\.duration, options: [.new]) { [weak self, weak item] _, _ in
        DispatchQueue.main.async {
          guard let self, let item else { return }
          self.report(item)
          if item === self.current { self.nowPlaying(item) }
        }
      })
      let nc = NotificationCenter.default
      item.tokens.append(nc.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: playerItem, queue: .main) { [weak self, weak item] _ in
        guard let self, let item else { return }
        if item.looping {
          guard item.wants else { return }
          item.player.seek(to: .zero)
          item.player.play()
          return
        }
        item.wants = false
        self.holdGap()
        self.report(item, ended: true)
        if item === self.current { self.nowPlaying(item) }
        self.event("ended", item)
      })
      item.tokens.append(nc.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: playerItem, queue: .main) { [weak self, weak item] n in
        guard let self, let item else { return }
        item.error = (n.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)?.localizedDescription ?? "The audio stopped."
        item.wants = false
        self.report(item)
      })
    }
    // Every half second of the clip while it plays; the JS moves its clock on between reports.
    item.timeObserver = item.player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main) { [weak self, weak item] _ in
      guard let self, let item, item.advancing else { return }
      self.report(item)
    }
  }

  private func play(_ item: Item) {
    // A muted clip (a View's decorative loop) just runs: it takes no sound, no lock screen and no
    // Picture in Picture from what is playing, and stops nothing.
    if item.player.isMuted {
      item.wants = true
      item.acquired = true
      item.error = nil
      item.player.play()
      if item.video { pullFor(1) }
      report(item)
      return
    }
    // A recording or a live call owns the session: a clip never plays over it.
    if Mic.shared.isRecording || Mic.shared.isHeldForVoice {
      item.wants = false
      if item.musicDeck { event("pause", item) } else { report(item) }
      return
    }
    if Mic.shared.isSpeaking { _ = Speech.shared.handle(["cmd": "tts.stop"]) }
    for other in items.values where other !== item && !other.player.isMuted && (other.wants || other.advancing) {
      // The incoming deck takes the controls, not the outgoing deck's sound. Only the
      // current pair may overlap; a video, voice tile or other audio still stops both.
      if item.musicDeck, other.musicDeck, item === current || other === current { continue }
      pause(other)
      event("pause", other)
    }
    interrupted.removeAll()
    item.wants = true
    item.acquired = true
    item.error = nil
    // The newer deck owns the controls even when resuming the pair in reverse order.
    if !item.musicDeck || current?.musicDeck != true || item.owner > (current?.owner ?? 0) { currentRef = item }
    if item.video {
      pipAttach(item)
      pullFor(1)
    }
    endGap()
    setUpCommands()
    refreshCommands()
    Mic.shared.forMedia { [weak self, weak item] ok in
      guard let self, let item, self.items[item.n] === item, item.wants else { return }
      guard ok else {
        item.wants = false
        self.report(item)
        return
      }
      if let d = Self.seconds(item.player.currentItem?.duration), item.player.currentTime().seconds >= d - 0.05 {
        item.player.seek(to: .zero)
      }
      item.player.play()
      if item === self.current { self.nowPlaying(item) }
      self.report(item)
    }
  }

  /// The player paused or played without being asked here (Picture in Picture's own buttons drive
  /// AVPlayer directly): what the clip is meant to do follows it, so the viewer and the mini player
  /// show Pause or Play as it really is. Checked again a moment later, so buffering, the end of the
  /// clip and an interruption (which pauses the players before its notice comes) aren't taken for it.
  private func reconcile(_ item: Item) {
    guard !item.released, !item.player.isMuted, item.acquired else { return }
    let status = item.player.timeControlStatus
    guard (status == .paused && item.wants) || (status == .playing && !item.wants) else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self, weak item] in
      guard let self, let item, !item.released, self.items[item.n] === item else { return }
      let now = item.player.timeControlStatus
      if now == .paused, item.wants, self.interrupted.isEmpty {
        if let d = Self.seconds(item.player.currentItem?.duration), item.player.currentTime().seconds >= d - 0.25 { return }
        item.wants = false
        self.event("pause", item)
        if item === self.current { self.nowPlaying(item) }
      } else if now == .playing, !item.wants {
        item.wants = true
        self.event("play", item)
        if item === self.current { self.nowPlaying(item) }
      }
    }
  }

  private func pause(_ item: Item) {
    item.wants = false
    interrupted.remove(ObjectIdentifier(item))
    item.player.pause()
  }

  /// A system pause is for the whole song, not just the deck holding the controls.
  private func remotePause(_ item: Item) {
    if item.musicDeck {
      for other in items.values where other !== item && other.musicDeck {
        pause(other)
        report(other)
      }
    }
    pause(item)
    event("pause", item)
  }

  private func seek(_ item: Item, to time: Double) {
    item.player.seek(to: CMTime(seconds: max(0, time), preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak item] _ in
      DispatchQueue.main.async {
        guard let self, let item else { return }
        if item.video { self.pullFor(0.5) }
        self.report(item)
        if item === self.current { self.nowPlaying(item) }
      }
    }
  }

  private func stop(_ item: Item) {
    pause(item)
    if item.video {
      sme_video_clear(UInt32(item.n), item.owner)
      if let out = item.output { item.player.currentItem?.remove(out) }
      pipDetach(item)
    }
    item.released = true
    item.observers.forEach { $0.invalidate() }
    item.observers.removeAll()
    item.tokens.forEach { NotificationCenter.default.removeObserver($0) }
    item.tokens.removeAll()
    if let t = item.timeObserver { item.player.removeTimeObserver(t) }
    item.timeObserver = nil
    item.player.replaceCurrentItem(with: nil)
    if items[item.n] === item { items.removeValue(forKey: item.n) }
    if item === current {
      // A cancelled handoff may leave the old deck playing.
      currentRef = item.musicDeck ? items.values.first { $0.musicDeck && $0.wants } : nil
      if let current {
        nowPlaying(current)
      } else {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        artworkKey = nil
      }
      refreshCommands()
    }
    if !holdsSession { Mic.shared.mediaDone() }
  }

  private func holdGap() {
    guard gap == .invalid, UIApplication.shared.applicationState != .active else { return }
    gap = UIApplication.shared.beginBackgroundTask(withName: "stella.playback.next") { [weak self] in self?.endGap() }
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.gapSeconds) { [weak self] in self?.endGap() }
  }

  private func endGap() {
    guard gap != .invalid else { return }
    UIApplication.shared.endBackgroundTask(gap)
    gap = .invalid
  }

  // MARK: Reports

  private func report(_ item: Item, ended: Bool = false) {
    let duration = Self.seconds(item.player.currentItem?.duration)
    var time = item.playbackTime.seconds
    if !time.isFinite { time = 0 }
    if ended, let d = duration { time = d }
    let ranges: [[Double]] = (item.player.currentItem?.loadedTimeRanges ?? []).compactMap {
      let r = $0.timeRangeValue
      let a = r.start.seconds, b = (r.start + r.duration).seconds
      return a.isFinite && b.isFinite ? [a, b] : nil
    }
    let playing = !ended && (item.wants || item.advancing)
    let m: [String: Any] = [
      "t": "phone.media", "kind": "state", "n": item.n, "target": item.target ?? NSNull(),
      "time": time, "duration": duration ?? NSNull(), "playing": playing, "advancing": !ended && item.advancing,
      "buffered": ranges, "error": item.error ?? NSNull(),
    ]
    deliver(m)
  }

  /// `ended`, `next`, `previous`, or `play` / `pause` that came from outside the app.
  private func event(_ kind: String, _ item: Item) {
    deliver(["t": "phone.media", "kind": kind, "n": item.n, "target": item.target ?? NSNull()])
    if kind == "play" || kind == "pause" { report(item) }
  }

  private func deliver(_ m: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: m), let line = String(data: data, encoding: .utf8) else { return }
    App.shared.js.deliver(line: line)
  }

  // MARK: The system's controls

  private func nowPlaying(_ item: Item) {
    let now = item.now ?? [:]
    let title = (now["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? Self.name(of: item.src)
    let elapsed = item.playbackTime.seconds
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: title,
      MPNowPlayingInfoPropertyMediaType: (item.video ? MPNowPlayingInfoMediaType.video : MPNowPlayingInfoMediaType.audio).rawValue,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: elapsed.isFinite ? max(0, elapsed) : 0,
      MPNowPlayingInfoPropertyPlaybackRate: item.advancing ? 1.0 : 0.0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
    ]
    info[MPMediaItemPropertyArtist] = (now["artist"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Stella"
    if let a = now["album"] as? String, !a.isEmpty { info[MPMediaItemPropertyAlbumTitle] = a }
    if let d = Self.seconds(item.player.currentItem?.duration) { info[MPMediaItemPropertyPlaybackDuration] = d }
    let center = MPNowPlayingInfoCenter.default()
    let art = now["artwork"] as? String
    if let art, art == artworkKey, let kept = center.nowPlayingInfo?[MPMediaItemPropertyArtwork] { info[MPMediaItemPropertyArtwork] = kept }
    center.nowPlayingInfo = info
    if let art, art != artworkKey {
      artworkKey = art
      loadArtwork(art) { [weak self, weak item] image in
        guard let self, let item, item === self.current, self.artworkKey == art, let image else { return }
        var info = center.nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        center.nowPlayingInfo = info
      }
    } else if art == nil {
      artworkKey = nil
    }
  }

  private func loadArtwork(_ src: String, done: @escaping (UIImage?) -> Void) {
    guard let url = Self.url(src) else { return done(nil) }
    if url.isFileURL { return done(UIImage(contentsOfFile: url.path)) }
    URLSession.shared.dataTask(with: url) { data, _, _ in
      let image = data.flatMap(UIImage.init(data:))
      DispatchQueue.main.async { done(image) }
    }.resume()
  }

  private func setUpCommands() {
    guard !commandsReady else { return }
    commandsReady = true
    let c = MPRemoteCommandCenter.shared()
    c.playCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.play(item)
      if item.wants { self.event("play", item) }
      return .success
    }
    c.pauseCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.remotePause(item)
      return .success
    }
    c.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      if item.wants || item.advancing {
        self.remotePause(item)
      } else {
        self.play(item)
        if item.wants { self.event("play", item) }
      }
      return .success
    }
    c.changePlaybackPositionCommand.addTarget { [weak self] e in
      guard let self, let item = self.current, let e = e as? MPChangePlaybackPositionCommandEvent else { return .noActionableNowPlayingItem }
      self.seek(item, to: e.positionTime)
      return .success
    }
    c.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skip)]
    c.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skip)]
    c.skipForwardCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.seek(item, to: item.player.currentTime().seconds + Self.skip)
      return .success
    }
    c.skipBackwardCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.seek(item, to: item.player.currentTime().seconds - Self.skip)
      return .success
    }
    c.nextTrackCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.event("next", item)
      return .success
    }
    c.previousTrackCommand.addTarget { [weak self] _ in
      guard let self, let item = self.current else { return .noActionableNowPlayingItem }
      self.event("previous", item)
      return .success
    }
  }

  /// Next/previous when the UI wired them, else ±15 s (an hour-long talk wants those).
  private func refreshCommands() {
    guard commandsReady else { return }
    let c = MPRemoteCommandCenter.shared()
    let has = current != nil
    let a = current?.target.flatMap { actions[$0] }
    let tracks = a != nil
    c.playCommand.isEnabled = has
    c.pauseCommand.isEnabled = has
    c.togglePlayPauseCommand.isEnabled = has
    c.changePlaybackPositionCommand.isEnabled = has
    c.nextTrackCommand.isEnabled = has && a?.next == true
    c.previousTrackCommand.isEnabled = has && a?.previous == true
    c.skipForwardCommand.isEnabled = has && !tracks
    c.skipBackwardCommand.isEnabled = has && !tracks
  }

  // MARK: Video pictures

  /// Pulls pictures on every display frame for `seconds` at least, and for as long as a video moves.
  private func pullFor(_ seconds: Double) {
    pullUntil = max(pullUntil, CACurrentMediaTime() + seconds)
    guard link == nil, items.values.contains(where: { $0.video }) else { return }
    let l = CADisplayLink(target: Pull(self), selector: #selector(Pull.tick))
    l.preferredFrameRateRange = CAFrameRateRange(minimum: 24, maximum: 60, preferred: 60)
    l.add(to: .main, forMode: .common)
    link = l
  }

  /// The newest picture of each video, to its element's surface.
  fileprivate func pull() {
    let host = CACurrentMediaTime()
    var moving = false
    for item in items.values {
      guard let out = item.output else { continue }
      if item.advancing { moving = true }
      let t = out.itemTime(forHostTime: host)
      guard out.hasNewPixelBuffer(forItemTime: t), let buffer = out.copyPixelBuffer(forItemTime: t, itemTimeForDisplay: nil) else { continue }
      _ = sme_video_pixel_buffer(UInt32(item.n), item.owner, Unmanaged.passUnretained(buffer).toOpaque())
    }
    if !moving && host > pullUntil {
      link?.invalidate()
      link = nil
    }
  }

  /// The display link's target, which holds Playback weakly (a link retains its target).
  private final class Pull: NSObject {
    weak var playback: Playback?
    init(_ p: Playback) { playback = p }
    @objc func tick() { playback?.pull() }
  }

  // MARK: Picture in Picture

  /// The video that last started rides a player layer behind the app, so it can go on in Picture
  /// in Picture when Stella leaves the screen while it plays.
  private func pipAttach(_ item: Item) {
    guard AVPictureInPictureController.isPictureInPictureSupported() else { return }
    if pipLayer == nil, let window = App.shared.window {
      let host = UIView(frame: window.bounds)
      host.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      host.isUserInteractionEnabled = false
      window.insertSubview(host, at: 0)
      let layer = AVPlayerLayer()
      layer.videoGravity = .resizeAspect
      layer.frame = host.bounds
      host.layer.addSublayer(layer)
      pipHost = host
      pipLayer = layer
      let controller = AVPictureInPictureController(playerLayer: layer)
      controller?.delegate = self
      controller?.canStartPictureInPictureAutomaticallyFromInline = true
      pipPossible = controller?.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { c, _ in
        AppLog.shared.write("info", "playback: picture in picture \(c.isPictureInPicturePossible ? "possible" : "not possible")")
      }
      pip = controller
    }
    pipHost?.frame = App.shared.window?.bounds ?? pipHost?.frame ?? .zero
    pipLayer?.frame = pipHost?.bounds ?? .zero
    guard pipItem !== item else { return }
    pipItem = item
    pipLayer?.player = item.player
  }

  private func pipDetach(_ item: Item) {
    guard pipItem === item else { return }
    if pip?.isPictureInPictureActive == true { pip?.stopPictureInPicture() }
    pipLayer?.player = nil
    pipItem = nil
  }

  func pictureInPictureControllerWillStartPictureInPicture(_ controller: AVPictureInPictureController) {
    // The layer keeps its player until it is up (or fails): taking it away now would leave an empty window.
    pipStarting = true
  }

  func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
    pipStarting = false
    guard let item = pipItem else { return }
    deliver(["t": "phone.media", "kind": "pip", "active": true, "n": item.n, "target": item.target ?? NSNull()])
  }

  func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
    pipStarting = false
    deliver(["t": "phone.media", "kind": "pip", "active": false, "n": pipItem?.n ?? NSNull(), "target": pipItem?.target ?? NSNull()])
    if let item = pipItem { report(item) }
    pullFor(0.5)
  }

  func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
    AppLog.shared.write("warn", "playback: picture in picture failed: \(error.localizedDescription)")
    pipStarting = false
    deliver(["t": "phone.media", "kind": "pip", "active": false, "n": pipItem?.n ?? NSNull(), "target": pipItem?.target ?? NSNull()])
    // Left in the background without a window: the clip goes on as sound, as one that never tried.
    if UIApplication.shared.applicationState == .background {
      pipLayer?.player = nil
      if let item = pipItem, item.wants { item.player.play() }
    }
  }

  /// The PiP window's way back: the JS opens the viewer on the clip, then the window flies into it.
  func pictureInPictureController(_ controller: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
    if let item = pipItem { deliver(["t": "phone.media", "kind": "restore", "n": item.n, "target": item.target ?? NSNull()]) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { completionHandler(true) }
  }

  // MARK: Interruptions

  private func interruption(_ n: Notification) {
    guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    switch type {
    case .began:
      // A late notice of an interruption from while the app was suspended isn't a new one.
      if (n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt) == AVAudioSession.InterruptionReason.appWasSuspended.rawValue { return }
      // iOS pauses the players itself; what they were meant to be doing is what may come back.
      let playing = items.values.filter { $0.wants }
      guard !playing.isEmpty else { return }
      for item in playing {
        pause(item)
        event("pause", item)
      }
      interrupted = Set(playing.map { ObjectIdentifier($0) })
    case .ended:
      // Music's shared transport restarts both decks in order. Resume only its active
      // deck here, never let dictionary iteration hand the lock screen to the old one.
      let resume = items.values.filter { interrupted.contains(ObjectIdentifier($0)) && !$0.released && (!$0.musicDeck || $0 === current) }
      interrupted.removeAll()
      let options = AVAudioSession.InterruptionOptions(rawValue: n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
      guard options.contains(.shouldResume) else { return }
      for item in resume {
        play(item)
        if item.wants { event("play", item) }
      }
    @unknown default:
      break
    }
  }

  // MARK: Helpers

  private static func url(_ src: String) -> URL? {
    if src.hasPrefix("http://") || src.hasPrefix("https://") || src.hasPrefix("file://") { return URL(string: src) }
    return URL(fileURLWithPath: src)
  }

  private static func seconds(_ t: CMTime?) -> Double? {
    guard let t, t.isNumeric else { return nil }
    let s = t.seconds
    return s.isFinite && s > 0 ? s : nil
  }

  /// A clip's name from its path or link: the file name without its extension.
  private static func name(of src: String) -> String {
    let u = url(src)
    let last = (u?.lastPathComponent ?? src).removingPercentEncoding ?? src
    let base = (last as NSString).deletingPathExtension
    return base.isEmpty ? "Audio" : base
  }
}