package com.stella.rune

import android.view.Surface

/**
 * Stella's Rune engine (`libstella_mobile_engine.so`, packages/mobile-rune/engine): the JNI
 * side of its C API (engine/src/android.rs over engine/src/ffi.rs). `nativePush` is called from
 * the JS thread; everything else on the main thread, where the engine lives. Sizes are dp, the
 * Android counterpart of iOS points.
 */
object Engine {
  init {
    // Before the engine's code runs: the Views VM reads the local zone from `TZ` (HostZone.kt).
    HostZone.apply()
    System.loadLibrary("stella_mobile_engine")
  }

  /** What the engine calls back, on the main thread (`wake` from any thread). */
  interface Callbacks {
    /** Engine → TS: one JSON line (UTF-8), for the JS thread's `__runeEvent`. */
    fun event(line: ByteArray)
    /** Engine → app: a JSON message (text fields, haptics, commands). */
    fun nativeMessage(json: ByteArray)
    /** The engine wants a frame. */
    fun wake()
  }

  /**
   * Once per process (later calls change nothing): `callbacks` must outlive every activity (the
   * app's `App`). `context`: the application's, for native code that reaches Android's Java APIs
   * (the device link's DNS).
   */
  @JvmStatic external fun nativeInit(callbacks: Callbacks, context: android.content.Context)
  /** After the JS was stopped for a new run (`app.reload`): what the old run left leaves the tree. */
  @JvmStatic external fun nativeResetTree()
  @JvmStatic external fun nativePush(frame: ByteArray, len: Int)
  /** Frames straight from V8's memory: `len` bytes at `offset` of a direct buffer (no copy on the way). */
  @JvmStatic external fun nativePushDirect(buffer: java.nio.ByteBuffer, offset: Int, len: Int)
  @JvmStatic external fun nativeCreate(surface: Surface, w: Float, h: Float, scale: Float, dark: Boolean): Long
  @JvmStatic external fun nativeSurfaceCreated(host: Long, surface: Surface, w: Float, h: Float, scale: Float): Boolean
  @JvmStatic external fun nativeSurfaceDestroyed(host: Long)
  @JvmStatic external fun nativeDestroy(host: Long)
  /** `out`: drew, animating, wake_after (s; negative: none), cpu_us. */
  @JvmStatic external fun nativeFrame(host: Long, out: DoubleArray)
  /** `out`: drew, animating, wake_after (s; negative: none), cpu_us, scrolling. */
  @JvmStatic external fun nativeFrameAt(host: Long, ahead: Double, out: DoubleArray)
  /** Direct `views.deliver` JSON straight to the view run, bypassing the bridge frame queue. */
  @JvmStatic external fun nativeViewsDeliver(json: ByteArray)
  @JvmStatic external fun nativeResize(host: Long, w: Float, h: Float, scale: Float)
  @JvmStatic external fun nativeSafeArea(host: Long, top: Float, right: Float, bottom: Float, left: Float)
  @JvmStatic external fun nativeSetDark(host: Long, dark: Boolean)
  @JvmStatic external fun nativeKeyboard(host: Long, height: Float)
  /** Where the keyboard is headed (target height in dp, reported to TS once as animation starts). */
  @JvmStatic external fun nativeKeyboardTarget(host: Long, height: Float)
  /** Live animated keyboard height in dp for this frame (elements with `keyboard` track it 1:1). */
  @JvmStatic external fun nativeKeyboardFrame(host: Long, height: Float)
  /** Releases GPU textures and caches after idle (`all = false`) or backgrounding (`all = true`). */
  @JvmStatic external fun nativeRest(host: Long, all: Boolean)
  /** Releases GPU textures unused by the last frame while passive motion continues. */
  @JvmStatic external fun nativeTrim(host: Long)
  /** Releases GPU textures and idle decoded images under system memory pressure. */
  @JvmStatic external fun nativeMemoryLow(host: Long)
  @JvmStatic external fun nativeAccessibility(host: Long, reduceTransparency: Boolean, increaseContrast: Boolean, reduceMotion: Boolean)
  /** A screen reader or another accessibility service started or stopped (mobile/a11y.rs). */
  @JvmStatic external fun nativeA11yActive(host: Long, on: Boolean)
  /** The list a screen reader moves through, as UTF-8 JSON. */
  @JvmStatic external fun nativeA11yElements(host: Long): ByteArray
  /** 0 activate, 1 increment, 2 decrement, 3 scroll into view, 4 scroll forward, 5 back, 6 focus. */
  @JvmStatic external fun nativeA11yAction(host: Long, id: Long, action: Int): Boolean
  /** The system's font scale (Settings › Display › Font size). */
  @JvmStatic external fun nativeTextScale(host: Long, scale: Float)
  /** phase 0 began, 1 moved, 2 ended, 3 cancelled; x, y in dp; time in seconds. */
  @JvmStatic external fun nativeTouch(host: Long, id: Long, phase: Int, x: Float, y: Float, time: Double)
  /** The gesture under way was lost: touches in flight end cancelled (a page being dragged springs home). */
  @JvmStatic external fun nativeTouchReset(host: Long, time: Double)
  /** Whether a tap ending at ([x], [y]) dp lands on a control marked `keepsKeyboard`. */
  @JvmStatic external fun nativeKeepsKeyboard(host: Long, x: Float, y: Float): Boolean
  @JvmStatic external fun nativeFieldEvent(node: Int, json: ByteArray)
  /** Web view `node`'s page event (NativeWebViews), as ffi.rs `sme_web_event`. */
  @JvmStatic external fun nativeWebEvent(node: Int, json: ByteArray)
  /** Whether a touch at window point (x, y) is for web view `node`'s page, not what Rune draws over it. */
  @JvmStatic external fun nativeWebHit(host: Long, node: Int, x: Float, y: Float): Boolean
  /**
   * `<video>` node [node]'s next picture (Videos.kt's frame thread): a decoded YUV 4:2:0 image's
   * planes as the decoder laid them out (direct buffers), its visible rect, the track's rotation
   * (degrees clockwise) and colour.
   */
  @JvmStatic external fun nativeVideoFrame(
    node: Int,
    owner: Long,
    y: java.nio.ByteBuffer, yRow: Int,
    u: java.nio.ByteBuffer, uRow: Int, uPixel: Int,
    v: java.nio.ByteBuffer, vRow: Int, vPixel: Int,
    left: Int, top: Int, width: Int, height: Int,
    rotation: Int, bt601: Boolean, fullRange: Boolean,
  )
  /** `<video>` node [node]'s still (its first frame, before a decoder runs): RGBA rows of [stride] bytes in a direct buffer. */
  @JvmStatic external fun nativeVideoStill(node: Int, owner: Long, rgba: java.nio.ByteBuffer, width: Int, height: Int, stride: Int)
  /** Player [owner] now plays into `<video>` node [node]: only its pictures show there (frames and clears from any other are dropped). */
  @JvmStatic external fun nativeVideoClaim(node: Int, owner: Long)
  /** Player [owner] went (or its clip moved to another node): its picture on [node] goes, unless another player has the node now. */
  @JvmStatic external fun nativeVideoClear(node: Int, owner: Long)
  @JvmStatic external fun nativeTraceStart()
  @JvmStatic external fun nativeTraceStop(): ByteArray
  @JvmStatic external fun nativeAccount(host: Long): ByteArray
}
