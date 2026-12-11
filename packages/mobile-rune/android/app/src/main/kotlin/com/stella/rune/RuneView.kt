package com.stella.rune

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.Choreographer
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.accessibility.AccessibilityNodeInfo
import kotlin.math.hypot

/**
 * The surface Rune draws the whole app into (Vulkan), one frame per `Choreographer` vsync while
 * the engine animates, at the display's rate (up to 120 Hz while scrolling/dragging/typing, 60 Hz
 * for passive motion, stepped down when hot). The engine's host is the process's (`App.host`):
 * the first view creates it, and a view in a recreated activity attaches its surface to it.
 * Touches go to Rune's own touch handling (scroll physics, presses, drags); text fields are real
 * `EditText`s placed over Rune's boxes (`NativeFields`). The counterpart of
 * ios/StellaRune/RuneView.swift.
 */
@SuppressLint("ViewConstructor")
class RuneView(context: Context, private val dark: () -> Boolean) : SurfaceView(context), SurfaceHolder.Callback {
  var host: Long
    get() = App.host
    private set(v) {
      App.host = v
    }

  /** Whether the host draws into this view's surface now. */
  private val drawing get() = hasSurface && App.surfaceView === this
  private var hasSurface = false
  private var lastW = 0
  private var lastH = 0
  private var lastScale = 0f
  private var scheduled = false
  private var inFrame = false
  private var wakeInFrame = false
  private var backgrounded = false
  private val main = Handler(Looper.getMainLooper())
  private val out = DoubleArray(5)
  private val wakeLater = Runnable { wake() }
  private val density get() = resources.displayMetrics.density
  private val renderScale get() = if (hot) minOf(density, 2f) else density
  var onFirstFrame: (() -> Unit)? = null
  private var drewFirst = false

  /** The first frame drawn after the UI's first content reached the engine (`contentRendered`). */
  var onContentDrawn: (() -> Unit)? = null
  private var contentSent = false
  private var contentDrawn = false

  /** True while Android's `WindowInsetsAnimation` is sliding the IME up or down. */
  @Volatile var keyboardMoving = false
  /** True between `onStart` and `onEnd` of an IME `WindowInsetsAnimation`, when `onProgress` drives frames. */
  @Volatile var keyboardAnimating = false
  /** Called if `keyboardWatchdog` expires without an `onProgress` tick, to reconcile settled insets. */
  var onKeyboardFallback: (() -> Unit)? = null
  private val keyboardWatchdog = Runnable {
    if (keyboardAnimating) {
      keyboardAnimating = false
      onKeyboardFallback?.invoke()
      wake()
    }
  }

  /** Active touch pointers: keep Choreographer ticking while a finger is down so LTPO / VRR stays high. */
  private val fingers = HashSet<Long>()
  private val downAt = HashMap<Int, Pair<Float, Float>>()

  /** Interactive high-rate tail (750 ms after the last finger, scroll, keyboard or rAF step). */
  private var fastUntilMs = 0L
  private var askedRate = 0f
  private var hot = false
  private var thermalListener: PowerManager.OnThermalStatusChangedListener? = null

  /** Idle memory trim: give back unused GPU textures 10 s after the last touch or keyboard move. */
  private var busyAtMs = SystemClock.uptimeMillis()
  private var rested = false
  private var restPending = false
  private val restTask = Runnable { runRest() }

  /** Frames presented and their CPU cost, for dev measurements (`perf.start` / `perf.stop`). */
  var frames = 0
    private set
  val frameCpuUs = ArrayList<Double>()
  val frameTimes = ArrayList<Double>()
  var recording = false

  /** What TalkBack and other accessibility services find inside the frame (Accessibility.kt). */
  val accessibility = RuneAccessibility(this)

  private val frameCallback = Choreographer.FrameCallback { frameTimeNanos ->
    val periodNs = (1e9 / peakRefreshRate()).toLong()
    stepFrame(frameTimeNanos, frameTimeNanos + periodNs)
  }

  private val vsyncCallback: Any? = if (Build.VERSION.SDK_INT >= 33) {
    Choreographer.VsyncCallback { data ->
      stepFrame(data.frameTimeNanos, data.preferredFrameTimeline.expectedPresentationTimeNanos)
    }
  } else {
    null
  }

  init {
    holder.addCallback(this)
    isFocusable = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    androidx.core.view.ViewCompat.setAccessibilityDelegate(this, accessibility)
    hot = readHot()
  }

  private fun readHot(): Boolean {
    if (BuildConfig.STELLA_DEV && App.forceHot) return true
    val pm = context.getSystemService(PowerManager::class.java) ?: return false
    return pm.currentThermalStatus >= PowerManager.THERMAL_STATUS_SEVERE
  }

  private fun peakRefreshRate(): Float {
    val d = display ?: return 60f
    var maxRate = d.mode?.refreshRate ?: 60f
    for (m in d.supportedModes) {
      if (m.physicalWidth == d.mode.physicalWidth && m.physicalHeight == d.mode.physicalHeight && m.refreshRate > maxRate) {
        maxRate = m.refreshRate
      }
    }
    return maxRate.coerceAtLeast(60f)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    accessibility.attach()
    val pm = context.getSystemService(PowerManager::class.java) ?: return
    val l = PowerManager.OnThermalStatusChangedListener { status ->
      main.post { onThermalStatus(status) }
    }
    thermalListener = l
    try {
      pm.addThermalStatusListener(l)
    } catch (_: Throwable) {}
    onThermalStatus(pm.currentThermalStatus)
  }

  override fun onDetachedFromWindow() {
    thermalListener?.let { l ->
      try {
        context.getSystemService(PowerManager::class.java)?.removeThermalStatusListener(l)
      } catch (_: Throwable) {}
    }
    thermalListener = null
    accessibility.detach()
    cancelScheduled()
    keyboardAnimating = false
    keyboardMoving = false
    main.removeCallbacks(keyboardWatchdog)
    main.removeCallbacks(wakeLater)
    main.removeCallbacks(restTask)
    restPending = false
    super.onDetachedFromWindow()
  }

  private fun onThermalStatus(status: Int) {
    val next = (BuildConfig.STELLA_DEV && App.forceHot) || status >= PowerManager.THERMAL_STATUS_SEVERE
    if (next == hot) return
    hot = next
    val s = renderScale
    if (host != 0L && drawing && lastW > 0 && lastH > 0 && s != lastScale) {
      lastScale = s
      Engine.nativeResize(host, lastW / density, lastH / density, s)
      wake()
    }
  }

  /** The JS has rendered its first content (`firstContent`): the next frame drawn shows it. */
  fun contentRendered() {
    if (contentSent) return
    contentSent = true
    wake()
  }

  /** The JS is starting over on an empty tree (a reload): its next first content counts again. */
  fun contentReset() {
    contentSent = false
    contentDrawn = false
  }

  override fun dispatchHoverEvent(event: MotionEvent): Boolean =
    accessibility.dispatchHoverEvent(event) || super.dispatchHoverEvent(event)

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    accessibility.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)

  override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: android.graphics.Rect?) {
    super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
    accessibility.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
  }

  override fun performAccessibilityAction(action: Int, arguments: android.os.Bundle?): Boolean = when (action) {
    AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> accessibility.scroll(true)
    AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> accessibility.scroll(false)
    else -> super.performAccessibilityAction(action, arguments)
  }

  // MARK: surface

  override fun surfaceCreated(holder: SurfaceHolder) {}

  override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
    val d = density
    val s = renderScale
    val w = width / d
    val h = height / d
    if (host == 0L) {
      App.mark("surface.ready")
      host = Engine.nativeCreate(holder.surface, w, h, s, dark())
      App.mark("engine.created")
      if (host == 0L) {
        AppLog.write("error", "the engine could not draw into the surface")
        return
      }
      hasSurface = true
      App.surfaceView = this
      App.onHostReady(this)
    } else if (!drawing) {
      // This view's surface again (back from the background), or a recreated activity's view
      // taking over the host: what may have changed meanwhile goes with it.
      hasSurface = Engine.nativeSurfaceCreated(host, holder.surface, w, h, s)
      if (hasSurface) {
        App.surfaceView = this
        Engine.nativeSetDark(host, dark())
        App.onHostReady(this)
      }
    } else if (width != lastW || height != lastH || s != lastScale) {
      Engine.nativeResize(host, w, h, s)
    }
    lastW = width
    lastH = height
    lastScale = s
    askedRate = 0f
    applyFrameRate(peakRefreshRate())
    wake()
  }

  override fun surfaceDestroyed(holder: SurfaceHolder) {
    // Only while the host still draws here: a newer view may have taken it over already.
    if (host != 0L && drawing) {
      Engine.nativeSurfaceDestroyed(host)
      App.surfaceView = null
    }
    hasSurface = false
    askedRate = 0f
    keyboardAnimating = false
    keyboardMoving = false
    main.removeCallbacks(keyboardWatchdog)
    cancelScheduled()
    main.removeCallbacks(wakeLater)
  }

  // MARK: lifecycle & memory

  fun enterBackground() {
    if (backgrounded) return
    backgrounded = true
    cancelScheduled()
    main.removeCallbacks(wakeLater)
    main.removeCallbacks(restTask)
    restPending = false
    // The fingers down now lift where no one sees: what they were doing ends cancelled.
    if (host != 0L) Engine.nativeTouchReset(host, SystemClock.uptimeMillis() / 1000.0)
    fingers.clear()
    downAt.clear()
    keyboardMoving = false
    keyboardAnimating = false
    main.removeCallbacks(keyboardWatchdog)
    // A requested animation frame stays wanted (rafWanted): it fires on the first frame back.
    if (host != 0L) Engine.nativeRest(host, true)
    rested = true
  }

  fun enterForeground() {
    if (!backgrounded) return
    backgrounded = false
    if (host != 0L) Engine.nativeTouchReset(host, SystemClock.uptimeMillis() / 1000.0)
    fingers.clear()
    downAt.clear()
    busyAtMs = SystemClock.uptimeMillis()
    rested = false
    wake()
  }

  fun memoryLow() {
    if (backgrounded || host == 0L) return
    Engine.nativeMemoryLow(host)
    rested = true
  }

  private fun restSoon(waitMs: Long = REST_AFTER_MS) {
    if (restPending || rested || backgrounded) return
    restPending = true
    main.postDelayed(restTask, waitMs)
  }

  private fun runRest() {
    restPending = false
    if (rested || backgrounded || host == 0L) return
    val left = REST_AFTER_MS - (SystemClock.uptimeMillis() - busyAtMs)
    if (left > 0) {
      restSoon(left)
    } else if (!scheduled) {
      Engine.nativeRest(host, false)
      rested = true
    } else {
      Engine.nativeTrim(host)
      restSoon(REST_AFTER_MS)
    }
  }

  // MARK: frames

  private fun postNextFrame() {
    if (scheduled || backgrounded || host == 0L || !drawing) return
    if (keyboardAnimating) {
      // `WindowInsetsAnimation.Callback.onProgress` already steps one frame per vsync; scheduling
      // a separate VsyncCallback would draw twice in the same vsync and stall vkAcquireNextImageKHR.
      // Watchdog is armed only by actual IME events (never reset by ordinary wakes).
      return
    }
    scheduled = true
    val ch = Choreographer.getInstance()
    if (Build.VERSION.SDK_INT >= 33 && vsyncCallback != null) {
      ch.postVsyncCallback(vsyncCallback as Choreographer.VsyncCallback)
    } else {
      ch.postFrameCallback(frameCallback)
    }
  }

  private fun armKeyboardWatchdog() {
    main.removeCallbacks(keyboardWatchdog)
    main.postDelayed(keyboardWatchdog, KEYBOARD_WATCHDOG_MS)
  }

  fun onKeyboardAnimationStart() {
    keyboardAnimating = true
    cancelScheduled()
    main.removeCallbacks(wakeLater)
    armKeyboardWatchdog()
  }

  fun onKeyboardAnimationEnd() {
    keyboardAnimating = false
    keyboardMoving = false
    main.removeCallbacks(keyboardWatchdog)
  }

  private fun cancelScheduled() {
    if (!scheduled) return
    scheduled = false
    val ch = Choreographer.getInstance()
    if (Build.VERSION.SDK_INT >= 33 && vsyncCallback != null) {
      ch.removeVsyncCallback(vsyncCallback as Choreographer.VsyncCallback)
    } else {
      ch.removeFrameCallback(frameCallback)
    }
  }

  private fun applyFrameRate(rate: Float) {
    if (Build.VERSION.SDK_INT < 30 || !hasSurface || rate == askedRate) return
    askedRate = rate
    try {
      holder.surface.setFrameRate(rate, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT)
    } catch (_: Throwable) {}
  }

  private fun pace(fast: Boolean, nowMs: Long) {
    if (fast) fastUntilMs = nowMs + FAST_TAIL_MS
    val interactive = fast || nowMs < fastUntilMs
    val maxRate = peakRefreshRate()
    val target = when {
      hot && interactive -> minOf(60f, maxRate)
      hot -> 30f
      interactive -> maxRate
      else -> minOf(60f, maxRate)
    }
    applyFrameRate(target)
  }

  /**
   * Draws one frame immediately during an active `WindowInsetsAnimation.Callback.onProgress` tick
   * so Rune's keyboard lift lands in the same Choreographer vsync as the IME layer instead of
   * trailing it by one frame. Main thread only.
   */
  fun stepKeyboardFrame() {
    if (host == 0L || !drawing || backgrounded || inFrame) return
    // Reclaim IME pacing if a previous watchdog timed out while the animation is still active.
    keyboardAnimating = true
    cancelScheduled()
    main.removeCallbacks(wakeLater)
    armKeyboardWatchdog()
    val nowNs = System.nanoTime()
    val periodNs = (1e9 / peakRefreshRate()).toLong()
    stepFrame(nowNs, nowNs + periodNs)
  }

  /** The engine wants a frame: on the next vsync. Any thread. */
  fun wake() {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      main.post { wake() }
      return
    }
    main.removeCallbacks(wakeLater)
    if (inFrame) {
      wakeInFrame = true
      return
    }
    postNextFrame()
  }

  private fun stepFrame(frameTimeNanos: Long, expectedPresentationNanos: Long) {
    scheduled = false
    if (host == 0L || !drawing || backgrounded) return
    inFrame = true
    wakeInFrame = false
    val nowNanos = System.nanoTime()
    val ahead = ((expectedPresentationNanos - nowNanos).coerceIn(0L, 100_000_000L)) / 1e9
    Engine.nativeFrameAt(host, ahead, out)
    val drew = out[0] != 0.0
    val animating = out[1] != 0.0
    val wakeAfter = out[2]
    val scrolling = out[4] != 0.0
    if (drew) {
      frames++
      if (recording) {
        frameCpuUs.add(out[3])
        frameTimes.add(frameTimeNanos / 1e9)
      }
      if (!drewFirst) {
        drewFirst = true
        onFirstFrame?.invoke()
      }
      if (contentSent && !contentDrawn) {
        contentDrawn = true
        onContentDrawn?.invoke()
      }
    }
    val nowMs = SystemClock.uptimeMillis()
    val activeInput = fingers.isNotEmpty() || keyboardMoving
    val fast = activeInput || scrolling || rafWanted || Mic.isRecording
    pace(fast, nowMs)
    if (activeInput) busyAtMs = nowMs
    if (activeInput || scrolling) rested = false
    if (!rested) restSoon()

    val rafFired = rafWanted
    if (rafFired) {
      rafWanted = false
      val periodNs = (expectedPresentationNanos - frameTimeNanos).coerceAtLeast(0L)
      App.js?.fireAnimationFrame((expectedPresentationNanos + periodNs) / 1e6)
    }

    // A stepped loop can be due on the very next presentation. Posting its wake through
    // a timer first can miss that vsync. Keep imminent deadlines on Choreographer.
    val imminent = wakeAfter >= 0 && wakeAfter <= 2.0 / 60.0
    val keepGoing = animating || imminent || wakeInFrame || fingers.isNotEmpty() || rafWanted
    inFrame = false
    wakeInFrame = false
    if (keepGoing) {
      postNextFrame()
    } else if (wakeAfter >= 0 && !keyboardAnimating) {
      main.postDelayed(wakeLater, maxOf(1L, (wakeAfter * 1000).toLong()))
    }
  }

  fun resetRecording() {
    frameCpuUs.clear()
    frameTimes.clear()
  }

  // MARK: touches

  /**
   * A tap (not a scroll) outside the native fields ends editing, as a web page's blur does, unless
   * it lands on a control marked `keepsKeyboard` (the composer's mic and dictation controls), which
   * leaves the keyboard as it was. [x], [y] in dp.
   */
  fun tapEnded(x: Float, y: Float) {
    if (host != 0L && Engine.nativeKeepsKeyboard(host, x, y)) return
    NativeFields.tapOutside()
  }

  /** A synthetic finger (the dev debug driver): phase 0 began, 1 moved, 2 ended, 3 cancelled; dp. */
  fun inject(id: Long, phase: Int, x: Float, y: Float) {
    if (host == 0L) return
    when (phase) {
      0, 1 -> fingers.add(id)
      2, 3 -> {
        fingers.remove(id)
        if (phase == 2) NativeFields.lastTouchEnd = System.nanoTime() / 1e9
      }
    }
    busyAtMs = SystemClock.uptimeMillis()
    rested = false
    Engine.nativeTouch(host, id, phase, x, y, System.nanoTime() / 1e9)
    wake()
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(e: MotionEvent): Boolean {
    if (host == 0L) return true
    val d = density
    busyAtMs = SystemClock.uptimeMillis()
    rested = false
    fun send(i: Int, phase: Int, x: Float = e.getX(i), y: Float = e.getY(i), t: Long = e.eventTime) {
      Engine.nativeTouch(host, e.getPointerId(i).toLong(), phase, x / d, y / d, t / 1000.0)
    }
    when (e.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
        // A first finger while others are still marked down: their lift (or cancel) never came,
        // so the gesture they were making is over before this one starts.
        if (e.actionMasked == MotionEvent.ACTION_DOWN && fingers.isNotEmpty()) {
          Engine.nativeTouchReset(host, e.eventTime / 1000.0)
          fingers.clear()
          downAt.clear()
        }
        val i = e.actionIndex
        val pid = e.getPointerId(i)
        fingers.add(pid.toLong())
        downAt[pid] = e.getX(i) to e.getY(i)
        send(i, 0)
      }
      MotionEvent.ACTION_MOVE -> {
        // The samples batched since the last frame too, for the scroll's velocity.
        for (hi in 0 until e.historySize) {
          for (i in 0 until e.pointerCount) {
            send(i, 1, e.getHistoricalX(i, hi), e.getHistoricalY(i, hi), e.getHistoricalEventTime(hi))
          }
        }
        for (i in 0 until e.pointerCount) send(i, 1)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
        val i = e.actionIndex
        val pid = e.getPointerId(i)
        fingers.remove(pid.toLong())
        NativeFields.lastTouchEnd = System.nanoTime() / 1e9
        send(i, 2)
        val start = downAt.remove(pid)
        if (start != null && hypot(e.getX(i) - start.first, e.getY(i) - start.second) < 10 * d) {
          tapEnded(e.getX(i) / d, e.getY(i) / d)
        }
      }
      MotionEvent.ACTION_CANCEL -> {
        for (i in 0 until e.pointerCount) send(i, 3)
        fingers.clear()
        downAt.clear()
      }
    }
    wake()
    return true
  }

  companion object {
    /**
     * True when JS requested a Choreographer-synced `requestAnimationFrame` callback not fired yet.
     * The process's, as the JS is: it waits out the background and an activity recreated meanwhile
     * (the JS asks again only once its callback ran: js/boot-dom.ts), and fires on the next frame drawn.
     */
    private var rafWanted = false

    /** Schedules one Choreographer-synced JS `requestAnimationFrame` callback. Main thread. */
    fun wantAnimationFrame() {
      rafWanted = true
      App.rune?.wake()
    }

    private const val REST_AFTER_MS = 10_000L
    private const val FAST_TAIL_MS = 750L
    private const val KEYBOARD_WATCHDOG_MS = 50L
  }
}
