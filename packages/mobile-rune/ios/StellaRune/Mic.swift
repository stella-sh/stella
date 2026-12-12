import AVFoundation
import QuartzCore
import UIKit

/// Dictation's microphone: AVAudioEngine's input, converted to the 16 kHz mono s16le frames
/// desktop dictation records (the desktop's `mic` events, per generation). `mic.start` answers
/// once the engine runs (after the permission prompt the first time) or with why it can't;
/// audio then arrives as `phone.mic {gen, kind:"audio", pcm}` (base64), and `mic.stop` ends
/// the generation with `kind:"ended"`.
///
/// As packages/mobile's prewarmed recorder: while the app is active and the microphone allowed,
/// the session is set up and the engine prepared ahead of the tap, so a tap only starts it.
/// Every AVAudioSession / AVAudioEngine call runs on `queue`, never the main thread the app
/// draws on. A recording keeps going in the background (UIBackgroundModes audio) until it's
/// stopped, as the React Native app's does.
///
/// While it records, it outlasts what other apps do to the audio hardware: when another app starts
/// sound, iOS often changes the hardware's sample rate or route, and AVAudioEngine then stops by
/// itself, posting only `AVAudioEngineConfigurationChange` (the recording went silent while the
/// composer still said it was recording). The tap is set up again for the new format and the
/// engine restarted; a recording whose buffers stop arriving for any other reason gets the same.
/// When the microphone can't come back (iOS won't start recording again from the background, an
/// interruption, the media services resetting) it ends as `failed`, and the UI keeps and
/// transcribes what was said up to then. Ending out of sight holds the app awake a little, so that
/// transcription finishes before iOS suspends it.
final class Mic {
  static let shared = Mic()
  /// Created lazily on `queue` inside `prepare()`, never on the main thread during launch, and
  /// made again for every setup (`tapInput()`): an engine kept across a change of audio route or
  /// sample rate goes on reporting its input's old format, and AVFAudio raises on a tap in it.
  private var engineStorage: AVAudioEngine?
  private var engine: AVAudioEngine {
    if let e = engineStorage { return e }
    let e = AVAudioEngine()
    engineStorage = e
    return e
  }
  private let queue = DispatchQueue(label: "stella.mic", qos: .userInteractive)
  private let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
  // packages/mobile's PREWARMED_RECORDING_OPTIONS: A2DP keeps Bluetooth headphones on their
  // full-quality output (HFP would switch the route, slowly, and drop it to call quality).
  private let options: AVAudioSession.CategoryOptions = [.mixWithOthers, .defaultToSpeaker, .allowBluetoothA2DP]
  // Main thread.
  private var gen = 0
  private var running = false
  /// True while the microphone is actively recording dictation (main thread).
  var isRecording: Bool { running }
  /// A live voice call holds the microphone and the session (main thread).
  var isHeldForVoice: Bool { heldForVoice }
  /// A reply is being read aloud (main thread).
  var isSpeaking: Bool { speaking }
  private var live = false
  private var observers: [NSObjectProtocol] = []
  /// A live voice call (VoicePeer) owns the microphone and the session meanwhile.
  private var heldForVoice = false
  /// A reply is being read aloud (Speech.swift) on the playback session.
  private var speaking = false
  /// Defer automatic `didBecomeActive` prewarm until after the first launch has settled (App.swift
  /// calls `prewarm()` 1.5 s after the first frame), so CoreAudio setup never contends with cold launch.
  private var launchSettled = false
  // `queue`.
  private var prepared = false
  // The generation tap frames belong to (0 drops them); the audio thread reads it.
  private let lock = NSLock()
  private var tapGen = 0
  /// Host time of a `mic.stop` still waiting for the tap to deliver what was said before it (0: none).
  private var stopAt: UInt64 = 0
  /// When the tap last delivered a buffer (`CACurrentMediaTime`; the audio thread writes it under `lock`).
  private var lastBufferAt: CFTimeInterval = 0
  /// Main thread: the stall check while recording, and how often this recording was restarted.
  private var watchdog: Timer?
  private var restarts = 0
  private var restarting = false
  /// Main thread: keeps the app running after a recording ends in the background, while JS transcribes it.
  private var finishing: UIBackgroundTaskIdentifier = .invalid
  private static let stallSeconds: CFTimeInterval = 2
  private static let maxRestarts = 5
  private static let finishHoldSeconds: TimeInterval = 25
  #if STELLA_DEV
  /// Dev builds can stand a recording in for the room (`STELLA_MIC_FILE`): the engine still
  /// captures, and its frames are swapped for the file's at the same pace.
  private var stand: (samples: [Int16], at: Int)?
  /// Dev builds: how many of the next taps use a sample rate the hardware no longer has, as one
  /// read before a change of route would (the driver's `mic?stale=`), so AVFAudio raises on them.
  private var staleTaps = 0
  #endif

  private init() {
    let nc = NotificationCenter.default
    nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.launchSettled else { return }
      self.prewarm()
    }
    nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      // A clip playing (or paused, for the lock screen to resume) keeps the session: Playback.swift.
      guard let self, !self.running, !self.heldForVoice, !self.speaking, !Playback.shared.holdsSession else { return }
      self.queue.async { self.release() }
    }
    // Another part of iOS reset or reconfigured the session: prepare again before the next tap.
    nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.queue.async { self.prepared = false }
    }
    // The audio hardware changed under the prepared engine while nothing records (another app's
    // sound, headphones): its tap's format is stale, so the next tap sets up a new one.
    nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] n in
      guard let self, !self.running else { return }
      let changed = n.object as AnyObject?
      self.queue.async { if changed != nil, changed === self.engineStorage { self.prepared = false } }
    }
  }

  /// Called at launch so the app-active observer exists before the first `didBecomeActive`.
  /// Media (`<audio>`, `<video>`) plays through the ringer switch from the start, as the React
  /// Native app's (expo-audio `playsInSilentMode`); dictation's playAndRecord does too.
  func setUp() {
    queue.async {
      let session = AVAudioSession.sharedInstance()
      if session.category != .playAndRecord { try? session.setCategory(.playback, mode: .default) }
    }
  }

  func handle(_ m: [String: Any]) -> Bool {
    switch m["cmd"] as? String {
    case "mic.start":
      start(m, gen: (m["gen"] as? NSNumber)?.intValue ?? 0)
    case "mic.stop":
      stop(gen: (m["gen"] as? NSNumber)?.intValue ?? 0)
      PhoneRequests.reply(m, nil)
    case "mic.permission":
      PhoneRequests.reply(m, ["status": Mic.permission()])
    case "mic.prewarm":
      prewarm()
    default:
      return false
    }
    return true
  }

  static func permission() -> String {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return "granted"
    case .denied: return "denied"
    default: return "undetermined"
    }
  }

  /// Sets the session up and prepares the engine while nothing records (never asks for the
  /// microphone: that waits for the first tap).
  func prewarm() {
    launchSettled = true
    guard !running, !heldForVoice, !speaking, !Playback.shared.holdsSession, UIApplication.shared.applicationState == .active, AVAudioApplication.shared.recordPermission == .granted else { return }
    queue.async { try? self.prepare() }
  }

  #if STELLA_DEV
  /// The next `n` taps in a stale format (the driver's `mic?stale=n`); the prepared engine is set up
  /// again at the next tap.
  func staleNextTaps(_ n: Int) {
    queue.async {
      self.staleTaps = n
      self.prepared = false
    }
  }

  /// The prepared session and engine let go while nothing records (the driver's `mic?warm=0`).
  func letGo() {
    guard !running else { return }
    queue.async { self.release() }
  }
  #endif

  /// Live voice takes the microphone (`true`): dictation stops and hands the session back, and
  /// warms up again once the call is over (`false`).
  func holdForVoice(_ held: Bool) {
    if !held && (Calls.shared.active || VoicePeer.shared.isOpen) { return }
    guard held != heldForVoice else { return }
    heldForVoice = held
    if held {
      Playback.shared.pauseAll()
      if running { finish(reason: "ended") }
      queue.async { self.release() }
    } else {
      prewarm()
    }
  }

  /// CallKit must configure the session *after* dictation has finished releasing it.
  func afterRelease(_ then: @escaping () -> Void) {
    queue.async { DispatchQueue.main.async(execute: then) }
  }

  /// A reply read aloud (Speech.swift) takes the session for playback: spoken audio that ducks
  /// other apps' sound (a car's music), on the speaker or the car rather than the earpiece. A
  /// recording in progress keeps it (`done(false)`). Main thread in and out.
  func forSpeech(_ done: @escaping (Bool) -> Void) {
    guard !running, !heldForVoice else { return done(false) }
    Playback.shared.pauseAll()
    speaking = true
    queue.async {
      let session = AVAudioSession.sharedInstance()
      if self.prepared { self.setTapGen(0); self.dropEngine(); self.prepared = false }
      var ok = true
      do {
        try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers, .interruptSpokenAudioAndMixWithOthers])
        try session.setActive(true)
      } catch {
        ok = false
        Mic.log("speech session: \(error.localizedDescription)")
      }
      DispatchQueue.main.async { done(ok) }
    }
  }

  /// The reply stopped: other apps' sound comes back up, and the microphone is prepared again for
  /// the next tap while the app is in front.
  func speechDone() {
    guard speaking else { return }
    speaking = false
    guard !running else { return }
    let keep = Playback.shared.holdsSession
    queue.async {
      if !keep { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
      try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
    }
    prewarm()
  }

  /// A clip is about to play (Playback.swift): the session goes to plain `.playback`, which
  /// doesn't mix with other apps and so owns the lock screen's controls, and a prepared but idle
  /// microphone lets go of it. A recording or a live call keeps the session, and the clip doesn't
  /// play (`done(false)`). Main thread in and out.
  func forMedia(_ done: @escaping (Bool) -> Void) {
    guard !running, !heldForVoice else { return done(false) }
    queue.async {
      if self.prepared { self.setTapGen(0); self.dropEngine(); self.prepared = false }
      let session = AVAudioSession.sharedInstance()
      var ok = true
      do {
        try session.setCategory(.playback, mode: .default, options: [])
        try session.setActive(true)
      } catch {
        ok = false
        Mic.log("media session: \(error.localizedDescription)")
      }
      DispatchQueue.main.async { done(ok && !self.running && !self.heldForVoice) }
    }
  }

  /// No clip is loaded any more: the microphone warms up again in front, and in the background
  /// the session goes back to other apps.
  func mediaDone() {
    guard !running, !speaking, !heldForVoice else { return }
    if UIApplication.shared.applicationState == .active {
      prewarm()
    } else {
      queue.async { self.release() }
    }
  }

  private func start(_ m: [String: Any], gen: Int) {
    guard !Calls.shared.active else { return PhoneRequests.fail(m, "Call in progress", code: "busy") }
    if running { finish(reason: "ended") }
    // Talking over a reply read aloud stops it.
    if speaking { _ = Speech.shared.handle(["cmd": "tts.stop"]) }
    // So does any clip playing (Playback.swift), or the microphone would take it down too.
    Playback.shared.pauseAll()
    self.gen = gen
    let begin = {
      self.queue.async {
        do {
          let t0 = CACurrentMediaTime()
          let wasPrepared = self.prepared
          try self.prepare()
          #if STELLA_DEV
          self.stand?.at = 0
          #endif
          self.setTapGen(gen)
          do {
            try self.startEngine()
          } catch where wasPrepared {
            // The hardware changed since the prewarm in a way nothing announced: set up anew once.
            Mic.log("the prewarmed engine wouldn't start (\(error.localizedDescription)); preparing again")
            self.prepared = false
            try self.prepare()
            try self.startEngine()
          }
          Mic.log("started in \(Mic.ms(since: t0)) ms (\(wasPrepared ? "prewarmed" : "cold"))")
          DispatchQueue.main.async {
            // A newer start owns the running engine now.
            guard self.gen == gen else { return PhoneRequests.fail(m, "Another dictation started.", code: "superseded") }
            self.began()
            PhoneRequests.reply(m, ["sampleRate": 16_000])
          }
        } catch {
          self.setTapGen(0)
          self.release()
          DispatchQueue.main.async {
            PhoneRequests.fail(m, "The microphone could not be opened: \(error.localizedDescription)", code: self.gen == gen ? "failed" : "superseded")
          }
        }
      }
    }
    if AVAudioApplication.shared.recordPermission == .granted { return begin() }
    AVAudioApplication.requestRecordPermission { granted in
      DispatchQueue.main.async {
        guard self.gen == gen && !Calls.shared.active else { return PhoneRequests.fail(m, "Another dictation started.", code: "superseded") }
        guard granted else {
          return PhoneRequests.fail(m, "Stella can't use the microphone. Turn it on in Settings › Stella.", code: "denied")
        }
        begin()
      }
    }
  }

  /// `queue`: the session in the dictation category and active, the input tapped and the engine
  /// prepared. Runs once until something undoes it.
  private func prepare() throws {
    let session = AVAudioSession.sharedInstance()
    if prepared, session.category == .playAndRecord { return }
    let t0 = CACurrentMediaTime()
    if prepared { release() }
    try session.setCategory(.playAndRecord, mode: .default, options: options)
    try session.setActive(true)
    try tapInput()
    #if STELLA_DEV
    stand = nil
    if let path = ProcessInfo.processInfo.environment["STELLA_MIC_FILE"], let samples = Mic.readFile(path) {
      stand = (samples, 0)
    }
    #endif
    prepared = true
    Mic.log("prepared in \(Mic.ms(since: t0)) ms")
  }

  /// `queue`: a new engine, its input tapped in the format the hardware has now, and prepared. The
  /// hardware can still change between reading the format and tapping it (AVFAudio then raises an
  /// Objective-C exception, which would abort the app): that is tried once more on another new
  /// engine, then reported as an error, so the recording fails instead of the app.
  private func tapInput() throws {
    var failure: Error?
    for attempt in 1...2 {
      dropEngine()
      let e = engine
      let input = e.inputNode
      var format = input.outputFormat(forBus: 0)
      #if STELLA_DEV
      if staleTaps > 0, let stale = AVAudioFormat(commonFormat: format.commonFormat, sampleRate: format.sampleRate == 44_100 ? 48_000 : 44_100, channels: format.channelCount, interleaved: format.isInterleaved) {
        staleTaps -= 1
        format = stale
      }
      #endif
      guard format.sampleRate > 0, format.channelCount > 0 else {
        dropEngine()
        throw NSError(domain: "StellaMic", code: 1, userInfo: [NSLocalizedDescriptionKey: "There's no microphone input."])
      }
      // Each tap owns its converter: the audio thread never reads one this queue replaces or drops.
      guard let converter = AVAudioConverter(from: format, to: target) else {
        dropEngine()
        throw NSError(domain: "StellaMic", code: 4, userInfo: [NSLocalizedDescriptionKey: "The microphone's format can't be converted."])
      }
      let raised = StellaCatchException {
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, when in
          self?.frame(buffer, when: when, converter: converter)
        }
        e.prepare()
      }
      guard let raised else { return }
      Mic.log("couldn't tap the input at \(Int(format.sampleRate)) Hz (attempt \(attempt)): \(raised.localizedDescription)")
      failure = raised
    }
    dropEngine()
    throw failure ?? NSError(domain: "StellaMic", code: 3, userInfo: [NSLocalizedDescriptionKey: "The microphone couldn't be set up."])
  }

  /// `queue`: the engine started, an Objective-C exception from AVFAudio thrown as an error.
  private func startEngine() throws {
    var failure: Error?
    if let raised = StellaCatchException({
      do { try self.engine.start() } catch { failure = error }
    }) { throw raised }
    if let failure { throw failure }
  }

  /// `queue`: the engine, its tap and its hold on the hardware let go of entirely.
  private func dropEngine() {
    guard let e = engineStorage else { return }
    engineStorage = nil
    _ = StellaCatchException {
      e.inputNode.removeTap(onBus: 0)
      e.stop()
      e.reset()
    }
  }

  /// `queue`: the engine stopped, still prepared for the next tap. It stops even when a hardware
  /// change marked it stale while a start was on its way (it may be running regardless); only the
  /// preparing again waits for a setup that is still good.
  private func idle() {
    setTapGen(0)
    guard let e = engineStorage else { return }
    let keep = prepared
    let raised = StellaCatchException {
      e.stop()
      if keep { e.prepare() }
    }
    if raised != nil { prepared = false }
  }

  /// `queue`: everything undone and the session handed back to other apps.
  private func release() {
    setTapGen(0)
    dropEngine()
    prepared = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private static func ms(since t0: CFTimeInterval) -> Int { Int(((CACurrentMediaTime() - t0) * 1000).rounded()) }

  private static func log(_ line: String) {
    DispatchQueue.main.async { AppLog.shared.write("info", "[mic] \(line)") }
  }

  private func setTapGen(_ g: Int) {
    lock.lock()
    tapGen = g
    stopAt = 0
    lock.unlock()
  }

  /// Main thread: the engine runs for `gen`.
  private func began() {
    running = true
    live = false
    restarts = 0
    restarting = false
    lock.lock()
    lastBufferAt = CACurrentMediaTime()
    lock.unlock()
    // packages/mobile keeps the screen awake while it records (`keepAwake`).
    UIApplication.shared.isIdleTimerDisabled = true
    let nc = NotificationCenter.default
    observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
      guard let self, self.running, (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue else { return }
      // A late notice of an interruption from while the app was suspended, not a new one.
      if (n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt) == AVAudioSession.InterruptionReason.appWasSuspended.rawValue { return }
      self.finish(reason: "failed", message: "The microphone was interrupted.")
    })
    // Another app's sound changed the hardware (sample rate, route): the engine has stopped itself.
    observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.running else { return }
      self.restart(because: "the audio hardware changed")
    })
    observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.running else { return }
      self.finish(reason: "failed", message: "The audio system restarted.")
    })
    watchdog?.invalidate()
    let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.checkStall() }
    RunLoop.main.add(timer, forMode: .common)
    watchdog = timer
  }

  /// Main thread, every second while recording: buffers stopped arriving without a word from iOS.
  private func checkStall() {
    guard running, !restarting else { return }
    lock.lock()
    let last = lastBufferAt
    let stopping = stopAt != 0
    lock.unlock()
    guard !stopping, CACurrentMediaTime() - last > Mic.stallSeconds else { return }
    restart(because: "no audio for \(Int(Mic.stallSeconds)) s")
  }

  /// Main thread: the tap set up again for the input's current format and the engine started again,
  /// the same recording going on; when it can't, the recording ends with what it has.
  private func restart(because why: String) {
    guard running, !restarting else { return }
    guard restarts < Mic.maxRestarts else {
      return finish(reason: "failed", message: "The microphone kept stopping.")
    }
    restarts += 1
    restarting = true
    let g = gen
    Mic.log("restarting (\(why))")
    queue.async {
      do {
        try self.retap()
        Mic.log("restarted")
        DispatchQueue.main.async {
          guard self.running, self.gen == g else { return }
          self.lock.lock()
          self.lastBufferAt = CACurrentMediaTime()
          self.lock.unlock()
          self.restarting = false
        }
      } catch {
        Mic.log("couldn't restart: \(error.localizedDescription)")
        DispatchQueue.main.async {
          guard self.running, self.gen == g else { return }
          self.restarting = false
          self.finish(reason: "failed", message: "The microphone stopped.")
        }
      }
    }
  }

  /// `queue`: a new engine tapped in the input's format now (`tapInput()`), and started.
  private func retap() throws {
    let session = AVAudioSession.sharedInstance()
    dropEngine()
    prepared = false
    if session.category != .playAndRecord { try session.setCategory(.playAndRecord, mode: .default, options: options) }
    try session.setActive(true)
    try tapInput()
    prepared = true
    try startEngine()
  }

  #if STELLA_DEV
  /// What iOS does when another app's sound changes the hardware (the engine stops itself and says
  /// so), or a recording whose buffers just stop (`mic?reconfigure=1`, `mic?stall=1` in the driver).
  func simulateTrouble(notify: Bool) {
    guard running else { return }
    queue.async {
      if notify { self.engine.stop() } else { self.engine.pause() }
      if notify {
        DispatchQueue.main.async { NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: self.engine) }
      }
    }
  }
  #endif

  /// Main thread: a recording that ended out of sight keeps the app running while the UI transcribes it.
  private func holdForTranscription() {
    guard finishing == .invalid else { return }
    let app = UIApplication.shared
    finishing = app.beginBackgroundTask(withName: "Stella dictation") { [weak self] in self?.endHold() }
    DispatchQueue.main.asyncAfter(deadline: .now() + Mic.finishHoldSeconds) { [weak self] in self?.endHold() }
  }

  private func endHold() {
    guard finishing != .invalid else { return }
    UIApplication.shared.endBackgroundTask(finishing)
    finishing = .invalid
  }

  /// One tap buffer → 16 kHz mono s16le → TS. Runs on the audio thread.
  private func frame(_ buffer: AVAudioPCMBuffer, when: AVAudioTime, converter: AVAudioConverter) {
    lock.lock()
    let g = tapGen
    let stopping = stopAt
    lastBufferAt = CACurrentMediaTime()
    lock.unlock()
    // Once a buffer reaches the stop, everything said before it is in hand: end after sending it.
    let lastFrameAt = when.isHostTimeValid
      ? when.hostTime + AVAudioTime.hostTime(forSeconds: Double(buffer.frameLength) / buffer.format.sampleRate)
      : mach_absolute_time()
    let covers = stopping != 0 && lastFrameAt >= stopping
    defer {
      if covers {
        DispatchQueue.main.async {
          guard self.running, g == self.gen else { return }
          self.finish(reason: "ended")
        }
      }
    }
    guard g != 0 else { return }
    let ratio = target.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 32)
    guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
    var fed = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if fed { status.pointee = .noDataNow; return nil }
      fed = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, out.frameLength > 0, let ch = out.int16ChannelData else { return }
    var data = Data(bytes: ch[0], count: Int(out.frameLength) * 2)
    #if STELLA_DEV
    if var s = stand {
      let n = Int(out.frameLength)
      var chunk = [Int16](repeating: 0, count: n)
      for i in 0..<n where s.at + i < s.samples.count { chunk[i] = s.samples[s.at + i] }
      s.at += n
      stand = s
      data = chunk.withUnsafeBufferPointer { Data(buffer: $0) }
    }
    #endif
    let pcm = data.base64EncodedString()
    DispatchQueue.main.async {
      guard self.running, g == self.gen else { return }
      if !self.live {
        self.live = true
        PhoneRequests.event("mic", ["gen": g, "kind": "live"])
      }
      PhoneRequests.event("mic", ["gen": g, "kind": "audio", "pcm": pcm])
    }
  }

  /// The tap still holds what was said just before the stop (it hands buffers over ~40–100 ms at a
  /// time), so the capture ends with the first buffer that reaches the stop, or after 250 ms.
  private func stop(gen g: Int) {
    guard running, g == gen else { return }
    lock.lock()
    let tapping = tapGen == g
    if tapping, stopAt == 0 { stopAt = mach_absolute_time() }
    lock.unlock()
    guard tapping, live else { return finish(reason: "ended") }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
      guard self.running, g == self.gen else { return }
      self.finish(reason: "ended")
    }
  }

  private func finish(reason: String, message: String? = nil) {
    let g = gen
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers = []
    watchdog?.invalidate()
    watchdog = nil
    restarting = false
    let wasRunning = running
    running = false
    UIApplication.shared.isIdleTimerDisabled = false
    // Ready for the next tap while the app is in front; handed back to other apps otherwise.
    let inFront = UIApplication.shared.applicationState == .active
    let outOfSight = UIApplication.shared.applicationState == .background
    if wasRunning, outOfSight { holdForTranscription() }
    queue.async {
      if wasRunning, inFront { self.idle() } else { self.release() }
    }
    if wasRunning { Mic.log("\(reason)\(message.map { ": \($0)" } ?? "")\(outOfSight ? " (in the background)" : "")") }
    var ev: [String: Any] = ["gen": g, "kind": reason]
    if let message { ev["message"] = message }
    PhoneRequests.event("mic", ev)
  }

  #if STELLA_DEV
  /// A WAV or other audio file as 16 kHz mono s16le.
  private static func readFile(_ path: String) -> [Int16]? {
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
          let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
          (try? file.read(into: src)) != nil else { return nil }
    let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
    guard let conv = AVAudioConverter(from: file.processingFormat, to: target),
          let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(src.frameLength) * 16_000 / file.processingFormat.sampleRate + 64)) else { return nil }
    var fed = false
    var error: NSError?
    conv.convert(to: out, error: &error) { _, status in
      if fed { status.pointee = .endOfStream; return nil }
      fed = true
      status.pointee = .haveData
      return src
    }
    guard error == nil, let ch = out.int16ChannelData else { return nil }
    return Array(UnsafeBufferPointer(start: ch[0], count: Int(out.frameLength)))
  }
  #endif
}
