import QuartzCore
import UIKit
import WebKit

/// The Metal layer Rune draws the whole app into, at the display's rate (120 Hz on ProMotion).
/// Touches go to Rune's own touch handling (scroll physics, presses, drags); text fields are
/// real `UITextView`s placed over Rune's boxes (`NativeFields`).
final class RuneView: UIView {
  override class var layerClass: AnyClass { CAMetalLayer.self }

  private(set) var host: OpaquePointer?
  private var link: CADisplayLink?
  private var wakeTimer: Timer?
  /// When a finger or the keyboard last moved the screen, and whether the engine has given its
  /// spare memory back since (`restSoon`).
  private var busyAt = CACurrentMediaTime()
  private var rested = false
  private var restTimer: Timer?
  /// How long the app is left alone before the engine gives back what the screen on show doesn't
  /// use: the full-screen textures a drawer, a sheet or a transition drew through (tens of MB each
  /// at 3x), which it makes again within the frame that next needs them.
  private static let restAfter: TimeInterval = 10
  private var lastSize: CGSize = .zero
  private var lastScale: CGFloat = 0
  var onFirstFrame: (() -> Void)?
  /// The app's first content is drawn and shown (the view was hidden until then).
  var onContentVisible: (() -> Void)?
  private var drewFirst = false
  /// Frames presented and their CPU cost, for the perf overlay and measurements.
  private(set) var frames = 0
  /// Display link ticks (drawn or not).
  private(set) var ticks = 0
  private(set) var frameCpuUs: [UInt64] = []
  private(set) var frameTimes: [CFTimeInterval] = []
  /// The display's frame period when each recorded frame was drawn (8.3 ms at 120 Hz).
  private(set) var framePeriods: [CFTimeInterval] = []
  /// Fingers on the screen. While one is down the display link keeps ticking, as a scroll
  /// view's tracking does: a link paused between touch moves lets ProMotion drop the refresh
  /// rate, and each move then waits for a slow vsync.
  private var fingers = Set<UInt64>()
  /// Per recorded frame: the keyboard overlap drawn, the focused field's bottom, the real keyboard's top.
  private(set) var frameKb: [[Double]] = []
  var recording = false
  /// The app is in the background: Metal refuses drawables and command buffers there (a frame
  /// submitted after `didEnterBackground` fails, its drawable never comes back, and the next
  /// `nextDrawable` waits for it forever, freezing the app when it returns). No frame is drawn
  /// until the app is back in the foreground.
  private(set) var backgrounded = false

  /// Until the UI's first render is drawn the view stays hidden and the window (the launch
  /// screen's colour) shows: frames drawn before it are empty, and the launch cross-fade would
  /// show them as a dark flash.
  private var contentPending = true

  func contentRendered() {
    guard contentPending else { return }
    contentPending = false
    wake()
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isHidden = true
    watchAppearance()
    isMultipleTouchEnabled = true
    backgroundColor = .black
    let layer = self.layer as! CAMetalLayer
    layer.pixelFormat = .bgra8Unorm
    layer.framebufferOnly = true
    // A frame shows in the Core Animation transaction it was drawn in, the one that moves the
    // native text fields to where it drew their boxes (NativeFields `place`), so a field never
    // trails its box while the keyboard or a growing composer moves it.
    layer.presentsWithTransaction = true
    #if STELLA_DEV
    // To weigh what the wait for each frame's scheduling costs (STELLA_PRESENT_TX=0: fields may trail).
    if ProcessInfo.processInfo.environment["STELLA_PRESENT_TX"] == "0" { layer.presentsWithTransaction = false }
    #endif
    layer.isOpaque = true
    contentScaleFactor = UIScreen.main.scale
  }

  required init?(coder: NSCoder) { fatalError() }

  // MARK: accessibility

  /// What VoiceOver finds inside the frame (Accessibility.swift).
  private(set) lazy var accessibility = RuneAccessibility(view: self)

  override var isAccessibilityElement: Bool {
    get { false }
    set {}
  }

  override var accessibilityElements: [Any]? {
    get {
      accessibility.start()
      return accessibility.elements
    }
    set {}
  }

  /// UIKit hands a status-bar tap (`scrollsToTop`) to a scroll view, and Rune's viewports aren't
  /// UIKit's: this one, never seen and letting every touch through, takes the tap and passes it
  /// on, and Rune glides the content under the screen's middle back to its top. Text views turn
  /// theirs off (NativeFields), as two candidates on screen would leave the tap with neither.
  private final class StatusBarTaps: UIScrollView, UIScrollViewDelegate {
    weak var rune: RuneView?

    override init(frame: CGRect) {
      super.init(frame: frame)
      showsVerticalScrollIndicator = false
      showsHorizontalScrollIndicator = false
      backgroundColor = .clear
      scrollsToTop = true
      delegate = self
    }

    required init?(coder: NSCoder) { fatalError() }

    /// UIKit only offers the tap to a scroll view that takes touches, so it does, and passes
    /// every one on to Rune under it.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

    /// Always a point below its top, so UIKit has somewhere to take it.
    func fit(_ bounds: CGRect) {
      frame = bounds
      contentSize = CGSize(width: bounds.width, height: bounds.height + 2)
      contentOffset = CGPoint(x: 0, y: 1)
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
      AppLog.shared.write("info", "[statusbar] tap: to the top")
      if let rune, let host = rune.host {
        sme_status_bar_tap(host)
        rune.wake()
      }
      return false
    }
  }

  private lazy var statusBarTaps: StatusBarTaps = {
    let v = StatusBarTaps(frame: bounds)
    v.rune = self
    insertSubview(v, at: 0)
    return v
  }()

  func start(dark: Bool) {
    guard host == nil else { return }
    let size = bounds.size
    let scale = Float(renderScale)
    let me = Unmanaged.passUnretained(self).toOpaque()
    host = sme_create(Unmanaged.passUnretained(layer).toOpaque(), Float(size.width), Float(size.height), scale, dark, { ctx in
      guard let ctx else { return }
      let view = Unmanaged<RuneView>.fromOpaque(ctx).takeUnretainedValue()
      if Thread.isMainThread { view.wake() } else { DispatchQueue.main.async { view.wake() } }
    }, me)
    lastSize = size
    lastScale = CGFloat(scale)
    pushInsets()
    pushAccessibility()
    // Posted on whichever thread noticed.
    NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.thermalChanged() }
    for name in [UIAccessibility.reduceTransparencyStatusDidChangeNotification, UIAccessibility.darkerSystemColorsStatusDidChangeNotification, UIAccessibility.reduceMotionStatusDidChangeNotification, UIContentSizeCategory.didChangeNotification] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.pushAccessibility() }
    }
    let link = CADisplayLink(target: self, selector: #selector(tick))
    if #available(iOS 15.0, *) {
      link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    }
    link.add(to: .main, forMode: .common)
    self.link = link
    allowDrawableTimeout()
    // It starts at launch before any screen (App.start): out of sight, drawing nothing, until the
    // phone's window holds it and its scene is in front. A frame asked of a layer on no screen
    // would wait a second for a drawable that never comes.
    if !onScreen { backgrounded = true; link.isPaused = true }
    let nc = NotificationCenter.default
    // The phone's scene, not the app: with a car screen up the app is in front even while the phone is locked.
    PhoneScreen.observe(.background) { [weak self] in self?.enterBackground() }
    PhoneScreen.observe(.foreground) { [weak self] in self?.enterForeground() }
    // Also on becoming active: the scene can start or come back without a willEnterForeground.
    PhoneScreen.observe(.active) { [weak self] in self?.enterForeground() }
    nc.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in self?.memoryLow() }
  }

  /// In a window whose scene is on the phone's screen.
  private var onScreen: Bool {
    guard let s = window?.windowScene else { return false }
    return s.activationState == .foregroundActive || s.activationState == .foregroundInactive
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard host != nil else { return }
    if window == nil { enterBackground() } else if onScreen { enterForeground() }
  }

  func wake() {
    wakeTimer?.invalidate()
    wakeTimer = nil
    guard !backgrounded else { return }
    link?.isPaused = false
  }

  /// Gives the engine's spare memory back once the app has been left alone for `restAfter`:
  /// all of it when the screen is still, and while something keeps moving by itself (the mascot
  /// turning over running tasks, a reply streaming in) only what its frames don't use, every
  /// `restAfter`. The screen is rarely still while tasks run, and what a menu, a sheet or the
  /// keyboard had drawn through stayed for as long as they did (48 MB on a 13 Pro Max).
  private func restSoon(after wait: TimeInterval = restAfter) {
    guard restTimer == nil, !rested, !backgrounded else { return }
    restTimer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
      guard let self else { return }
      self.restTimer = nil
      guard !self.rested, !self.backgrounded, let host = self.host else { return }
      let left = Self.restAfter - (CACurrentMediaTime() - self.busyAt)
      if left > 0 {
        // Touched since the timer was set: look again when that touch is `restAfter` old.
        self.restSoon(after: left)
      } else if self.link?.isPaused != false {
        sme_rest(host, false)
        self.rested = true
      } else {
        // In the middle of something moving: a full rest would make its next frame paint every cache again.
        sme_trim(host)
        self.restSoon()
      }
    }
  }

  /// The system says memory is low: the same, at once.
  private func memoryLow() {
    guard !backgrounded, let host else { return }
    sme_memory_low(host)
    rested = true
  }

  private func enterBackground() {
    guard !backgrounded else { return }
    backgrounded = true
    wakeTimer?.invalidate()
    wakeTimer = nil
    link?.isPaused = true
    // Out of sight the engine keeps no texture its next frame can make again (most of the app's
    // memory): a small app in the background is one iOS leaves running.
    restTimer?.invalidate()
    restTimer = nil
    if let host { sme_rest(host, true) }
    rested = true
    // The fingers down now lift where no one sees: what they were doing ends cancelled.
    if let host { sme_touch_reset(host, CACurrentMediaTime()) }
    downAt.removeAll()
    fingers.removeAll()
    dragFrom.removeAll()
    #if STELLA_DEV
    Trace.mark("app.background")
    #endif
    App.shared.js.deliver(line: #"{"t":"app.visible","visible":false}"#)
  }

  private func enterForeground() {
    guard backgrounded else { return }
    backgrounded = false
    if let host { sme_touch_reset(host, CACurrentMediaTime()) }
    downAt.removeAll()
    fingers.removeAll()
    dragFrom.removeAll()
    #if STELLA_DEV
    Trace.mark("app.foreground")
    #endif
    if let host {
      // Whatever changed while away (size, safe area, appearance) and a whole fresh frame.
      let size = bounds.size
      let scale = renderScale
      lastSize = size
      lastScale = scale
      sme_resize(host, Float(size.width), Float(size.height), Float(scale))
      allowDrawableTimeout()
      pushInsets()
      sme_set_dark(host, traitCollection.userInterfaceStyle == .dark)
    }
    App.shared.js.deliver(line: #"{"t":"app.visible","visible":true}"#)
    wake()
  }

  /// wgpu configures the layer to wait for a drawable forever. A drawable lost anyway (the system
  /// reclaiming them around a background transition) would then hang the main thread for good;
  /// with the timeout, `nextDrawable` gives up after a second and the frame is skipped.
  private func allowDrawableTimeout() {
    (layer as! CAMetalLayer).allowsNextDrawableTimeout = true
  }

  @objc private func tick(_ l: CADisplayLink) {
    guard let host else { return }
    if backgrounded {
      l.isPaused = true
      return
    }
    ticks += 1
    let began = CACurrentMediaTime()
    KeyboardWatch.shared.frameDuration = l.targetTimestamp - l.timestamp
    KeyboardWatch.shared.frame(host, target: l.targetTimestamp, scale: renderScale)
    // Step motion to when this frame reaches the screen, not to when this callback happened to run.
    let f = sme_frame_at(host, l.targetTimestamp - CACurrentMediaTime())
    if f.drew {
      frames += 1
      if recording {
        frameCpuUs.append(f.cpu_us)
        frameTimes.append(l.timestamp)
        framePeriods.append(l.targetTimestamp - l.timestamp)
        #if STELLA_DEV
        frameKb.append([Double(KeyboardWatch.shared.liveValue), Double(NativeFields.shared.focusedBottom ?? -1), Double(KeyboardWatch.shared.realKeyboardTop()), KeyboardWatch.shared.fromScrub ? 1 : 0, CACurrentMediaTime() - l.timestamp])
        #endif
      }
      #if STELLA_DEV
      Trace.drew(at: CACurrentMediaTime())
      #endif
      if !drewFirst {
        drewFirst = true
        onFirstFrame?()
      }
      if !contentPending, isHidden {
        isHidden = false
        onContentVisible?()
        #if STELLA_DEV
        Trace.mark("content.visible")
        #endif
      }
    }
    pace(l, fast: !fingers.isEmpty || f.scrolling || KeyboardWatch.shared.moving || Mic.shared.isRecording)
    // A list following a reply as it streams scrolls for minutes with nobody touching it, so
    // only a finger or the keyboard puts the trim off; a coast ends long before `restAfter`.
    if !fingers.isEmpty || KeyboardWatch.shared.moving { busyAt = began }
    if !fingers.isEmpty || f.scrolling || KeyboardWatch.shared.moving { rested = false }
    if !rested { restSoon() }
    let rafFired = rafWanted
    if rafFired {
      rafWanted = false
      // Step JS animation frames (e.g. dictation waveform) on the display link's exact monotonic
      // presentation clock so bars glide 1:1 with vsync without setTimeout drift or beat hitches.
      let period = max(0, l.targetTimestamp - l.timestamp)
      App.shared.js.fireAnimationFrame(atMs: (l.targetTimestamp + period) * 1000)
    }
    // Keep the display link running across the frame while an rAF callback is in flight so it
    // doesn't pause and immediately unpause every vsync; once rAF stops, the next tick rests.
    // Rune's stepped loops report a deadline, not continuous motion. Restarting a paused
    // display link via Timer can miss the next refresh (60 Hz becomes 30). As in Rune's
    // iOS host, stay on the presentation clock for deadlines within two 60 Hz frames.
    let imminent = f.wake_after >= 0 && f.wake_after <= 2.0 / 60.0
    let rests = !f.animating && !imminent && !KeyboardWatch.shared.moving && fingers.isEmpty && !rafFired && !rafWanted
    LagRecorder.shared.hold(.keyboard, KeyboardWatch.shared.moving)
    if fingers.isEmpty && !f.animating {
      LagRecorder.shared.hold(.scroll, false)
      LagRecorder.shared.hold(.drag, false)
    }
    LagRecorder.shared.tick(l, began: began, frame: f, touching: !fingers.isEmpty, keyboard: KeyboardWatch.shared.moving || KeyboardWatch.shared.liveValue > 0, continues: !rests, askedHz: paceTop)
    if rests {
      l.isPaused = true
      if f.wake_after >= 0 {
        wakeTimer?.invalidate()
        wakeTimer = Timer.scheduledTimer(withTimeInterval: max(0.001, f.wake_after), repeats: false) { [weak self] _ in self?.wake() }
      }
    }
  }

  /// The highest rate the display link runs at now (`pace`).
  private var paceTop: Float = 120
  /// True when JS requested a display-link-synced animation frame (`__native.requestFrame`).
  private var rafWanted = false

  /// Schedules one vsync-locked animation frame callback on the next `CADisplayLink` tick.
  func wantAnimationFrame() {
    rafWanted = true
    wake()
  }

  /// Timestamp until which interactive motion keeps its fast refresh rate across consecutive
  /// swipes/taps/transitions, preventing ProMotion mode-thrashing and hot-mode 30 Hz drops.
  private var fastUntil: CFTimeInterval = 0
  private static let interactiveTail: TimeInterval = 0.75

  /// The display link's rate: 120 Hz for interactive motion (touch, scroll/coast, drawer stage,
  /// keyboard, and a short 0.75 s tail covering taps/menus/sheets/consecutive swipes); 60 Hz for
  /// passive background loops (shimmer, mascot, dictation meter). While iOS reports the phone hot
  /// (`Self.hot`), interactive motion keeps a hard 60 Hz floor (never 30 Hz) and only unattended
  /// passive loops drop to 30 Hz. Motion steps to each frame's target time at any rate.
  /// Typing into a native field: the display runs at its interactive rate for a moment, as for a touch.
  func interactive() {
    if let link { pace(link, fast: true) }
  }

  private func pace(_ l: CADisplayLink, fast: Bool) {
    guard #available(iOS 15.0, *) else { return }
    let now = CACurrentMediaTime()
    if fast { fastUntil = max(fastUntil, now + Self.interactiveTail) }
    let interactive = fast || now < fastUntil
    let hot = Self.hot
    let top: Float = interactive ? (hot ? 60 : 120) : (hot ? 30 : 60)
    guard top != paceTop else { return }
    paceTop = top
    l.preferredFrameRateRange = top == 120 ? CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120) : CAFrameRateRange(minimum: top, maximum: top, preferred: top)
  }

  func resetRecording() {
    frameCpuUs.removeAll()
    frameTimes.removeAll()
    framePeriods.removeAll()
    frameKb.removeAll()
  }

  /// A web page shown over Rune takes the status bar's tap itself (its own scroll view), so the
  /// stand-in steps aside while one is up: with two candidates UIKit would scroll neither.
  private func pageTakesStatusBar(leaving: UIView? = nil) {
    statusBarTaps.scrollsToTop = !subviews.contains { $0 !== leaving && $0 is WKWebView }
  }

  override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    if subview is WKWebView { pageTakesStatusBar() }
  }

  override func willRemoveSubview(_ subview: UIView) {
    super.willRemoveSubview(subview)
    if subview is WKWebView { pageTakesStatusBar(leaving: subview) }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    statusBarTaps.fit(bounds)
    let size = bounds.size
    let scale = renderScale
    (layer as! CAMetalLayer).drawableSize = CGSize(width: size.width * scale, height: size.height * scale)
    if let host, size != lastSize || scale != lastScale {
      lastSize = size
      lastScale = scale
      sme_resize(host, Float(size.width), Float(size.height), Float(scale))
      allowDrawableTimeout()
      wake()
    }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    pushInsets()
  }

  /// Whether iOS reports the phone hot (thermal state serious or critical): it is throttling the
  /// processor and graphics, so the app halves its frame rate (`pace`) and draws at 2x rather than 3x
  /// (`renderScale`, under half the pixels to shade), and a hot phone stays smooth at the lower rate
  /// instead of missing frames at the higher one. Its glass stays glass, as iOS's own does when hot.
  static var hot: Bool {
    #if STELLA_DEV
    if forcedHot { return true }
    #endif
    return ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue
  }

  #if STELLA_DEV
  /// Dev launches can act hot on a cool phone (`STELLA_FORCE_HOT=1`).
  private static let forcedHot = ProcessInfo.processInfo.environment["STELLA_FORCE_HOT"] == "1"
  #endif

  /// Device pixels per point the app draws at: the screen's, or at most 2 while the phone is hot
  /// (`hot`); the layer scales the frame to the screen.
  private var renderScale: CGFloat {
    let screen = window?.screen.scale ?? UIScreen.main.scale
    return Self.hot ? min(screen, 2) : screen
  }

  /// The phone got hot or cooled down: the scale that suits it.
  private func thermalChanged() {
    setNeedsLayout()
    wake()
  }

  /// Reduce Transparency turns Rune's glass solid; Increase Contrast strengthens its edges.
  private func pushAccessibility() {
    guard let host else { return }
    sme_accessibility(host, UIAccessibility.isReduceTransparencyEnabled, UIAccessibility.isDarkerSystemColorsEnabled, UIAccessibility.isReduceMotionEnabled)
    accessibility.sync()
    wake()
  }

  private func pushInsets() {
    guard let host else { return }
    let i = safeAreaInsets
    sme_safe_area(host, Float(i.top), Float(i.right), Float(i.bottom), Float(i.left))
  }

  /// Follows light and dark mode (the system's, or the window's override).
  private func watchAppearance() {
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: RuneView, _: UITraitCollection) in
      guard let host = view.host else { return }
      sme_set_dark(host, view.traitCollection.userInterfaceStyle == .dark)
    }
  }

  // MARK: touches

  private func send(_ touches: Set<UITouch>, _ phase: UInt32) {
    guard let host else { return }
    for t in touches {
      let p = t.location(in: self)
      let id = UInt64(UInt(bitPattern: ObjectIdentifier(t).hashValue))
      track(id, phase, p)
      dismissKeyboardOnCross(id, phase, p)
      sme_touch(host, id, phase, Float(p.x), Float(p.y), t.timestamp)
    }
    if let link { pace(link, fast: true) }
    wake()
  }

  private var downAt: [ObjectIdentifier: CGPoint] = [:]

  /// Where each finger went down (y, points), for the keyboard's interactive dismissal.
  private var startY: [UInt64: CGFloat] = [:]
  /// How far above the focused text the composer's box begins (points): the line a finger
  /// crosses to take the keyboard down.
  private static let composerLip: CGFloat = 12

  /// UIKit's `.interactive` keyboard dismissal, for Rune's scrolling: scrolling the chat leaves
  /// the keyboard up, and a finger that started above the composer and drags down onto it lets
  /// the keyboard go, the composer riding it down (KeyboardWatch). Fingers that start on the
  /// composer are the text view's, and a tap ends no editing here.
  private func dismissKeyboardOnCross(_ id: UInt64, _ phase: UInt32, _ p: CGPoint) {
    switch phase {
    case 0: startY[id] = p.y
    case 1:
      guard let y0 = startY[id], let top = NativeFields.shared.focusedTop(in: self) else { return }
      let line = top - Self.composerLip
      guard y0 < line, p.y >= line, p.y - y0 > 10 else { return }
      startY[id] = nil
      NativeFields.shared.container?.endEditing(true)
    default: startY[id] = nil
    }
  }

  private func track(_ id: UInt64, _ phase: UInt32, _ p: CGPoint) {
    if phase <= 1 { fingers.insert(id) } else { fingers.remove(id) }
    // A finger that travels is a scroll (or a drawer's drag) for the lag recorder, which counts
    // it from here until the glide after it comes to rest.
    switch phase {
    case 0: dragFrom[id] = p
    case 1:
      if let a = dragFrom[id], hypot(p.x - a.x, p.y - a.y) >= 10 {
        dragFrom[id] = nil
        LagRecorder.shared.hold(abs(p.y - a.y) >= abs(p.x - a.x) ? .scroll : .drag, true)
      }
    default: dragFrom[id] = nil
    }
  }

  private var dragFrom: [UInt64: CGPoint] = [:]

  /// A synthetic finger (the dev debug driver): phase 0 began, 1 moved, 2 ended, 3 cancelled.
  /// `time`: when the finger was there (a scripted gesture's own timeline), else now.
  func inject(id: UInt64, phase: UInt32, at p: CGPoint, time: Double? = nil) {
    guard let host else { return }
    if phase == 2 { NativeFields.shared.lastTouchEnd = CACurrentMediaTime() }
    track(id, phase, p)
    dismissKeyboardOnCross(id, phase, p)
    sme_touch(host, id, phase, Float(p.x), Float(p.y), time ?? CACurrentMediaTime())
    if let link { pace(link, fast: true) }
    wake()
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    // Only new fingers on the screen while others are still marked down: their end never came,
    // so the gesture they were making is over before this one starts.
    if !fingers.isEmpty, let host, (event?.allTouches ?? touches).allSatisfy({ $0.phase == .began }) {
      sme_touch_reset(host, CACurrentMediaTime())
      fingers.removeAll()
      downAt.removeAll()
      dragFrom.removeAll()
    }
    for t in touches { downAt[ObjectIdentifier(t)] = t.location(in: self) }
    send(touches, 0)
  }
  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) { send(touches, 1) }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    NativeFields.shared.lastTouchEnd = CACurrentMediaTime()
    send(touches, 2)
    for t in touches {
      if let d = downAt.removeValue(forKey: ObjectIdentifier(t)), hypot(t.location(in: self).x - d.x, t.location(in: self).y - d.y) < 10 {
        tapEnded(at: t.location(in: self))
      }
    }
  }

  /// A tap (not a scroll) outside the native fields ends editing, as a web page's blur does,
  /// unless it lands on a control marked `keepsKeyboard` (the composer's mic and dictation
  /// controls), which leaves the keyboard as it was.
  func tapEnded(at p: CGPoint) {
    if let host, sme_keeps_keyboard(host, Float(p.x), Float(p.y)) { return }
    NativeFields.shared.tapOutside(at: p)
  }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    for t in touches { downAt.removeValue(forKey: ObjectIdentifier(t)) }
    send(touches, 3)
  }
}
