package com.stella.rune

import android.annotation.SuppressLint
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.app.PictureInPictureUiState
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsAnimation
import android.view.WindowInsetsController
import android.webkit.MimeTypeMap
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale

/**
 * The whole app: one Rune view (Vulkan), the JS runtime driving it, and Android's text fields.
 * The engine, its host and the JS live as long as the process, not the activity: when the system
 * destroys and recreates the activity (a configuration change, "Don't keep activities", the
 * activity reclaimed in the background), the new one shows the same engine and JS again. The
 * engine calls back into this object, never into an activity.
 */
@SuppressLint("StaticFieldLeak")
object App : Engine.Callbacks {
  @Volatile var activity: MainActivity? = null
  /** The current activity's view; the engine's `wake` reaches it from any thread. */
  @Volatile var rune: RuneView? = null
  @Volatile var js: JSRuntime? = null
  /** The engine's host (`nativeCreate`), one per process; 0 until the first surface. */
  var host: Long = 0
  /** The view whose surface the host draws into now, if any. */
  var surfaceView: RuneView? = null
  private var booted = false
  lateinit var appContext: Context
    private set
  /** The script the running JS was started with (Ota.Script: an OTA bundle's checked bytes, or the baked app.js). */
  private lateinit var script: Ota.Script
  /** What the bundle was started with, for a reload; and how many reloads this process has had. */
  private var bootEnv: Map<String, Any?> = emptyMap()
  private var reloads = 0
  /** Whether the app is on screen, as TS last heard (`app.visible`). */
  private var visible = true
  /** Monotonic visibility epoch: guards delayed background purges against a newer foregrounded Activity. */
  var visibilityEpoch = 0L
    private set
  /** An activity is showing the app (a process started for a notification has none). */
  val onScreen get() = visible && activity != null
  var dark = false
  /** The app's own theme (`webview.colorScheme`), which needn't follow the system's; null until it says. */
  var themeDark: Boolean? = null
  /** What native menus and dialogs shown over the app match. */
  val uiDark get() = themeDark ?: dark
  /** The caret and selection colour when a field names none. */
  var accent = Color.rgb(0x5b, 0x6c, 0xff)
  var firstFrameMs = 0.0
  var firstContentMs = 0.0
  /** When a frame showing the UI's first content was drawn (the OTA trial's proof the UI is up). */
  var contentDrawnMs = 0.0
  private var perfWallStartMs = 0L
  private var perfCpuStartMs = 0L
  private val traceMarks = ArrayList<Pair<String, Double>>()
  private val traceLock = Any()

  fun mark(name: String) {
    if (!BuildConfig.STELLA_DEV) return
    val ms = SystemClock.uptimeMillis() - processStartMs
    val out = synchronized(traceLock) {
      traceMarks.add(name to ms)
      JSONArray().apply {
        for ((k, v) in traceMarks) put(JSONArray().put(k).put(v))
      }.toString()
    }
    try {
      File(File(appContext.filesDir, "Documents").also { it.mkdirs() }, "marks.json").writeText(out)
    } catch (_: Throwable) {}
  }
  /** Insets in dp, kept until the engine's host exists. */
  var safeArea = floatArrayOf(0f, 0f, 0f, 0f)
  var keyboard = 0f
  val processStartMs: Double = Process.getStartUptimeMillis().toDouble()
  /** Development builds' `STELLA_*` launch settings (empty in store builds). */
  var devEnv: Map<String, Any?> = emptyMap()
    private set
  /** Dev builds: log every engine → app message (`--ez STELLA_TRACE_NATIVE true`). */
  var traceNative = false
  /** Dev builds: simulate severe thermal state (`-e STELLA_FORCE_HOT 1`). */
  var forceHot = false
  /** What the app calls itself on its HTTP requests and in `navigator.userAgent`: an Android phone, as Chrome on one does. */
  val userAgent: String = "Mozilla/5.0 (Linux; Android ${Build.VERSION.RELEASE}; ${Build.MODEL}) AppleWebKit/537.36 (KHTML, like Gecko) StellaRune/0.1 Mobile Safari/537.36"

  // Engine.Callbacks, through JNI (engine/src/android.rs).
  override fun event(line: ByteArray) {
    js?.deliver(line)
  }

  override fun nativeMessage(json: ByteArray) {
    val m = try { JSONObject(String(json, Charsets.UTF_8)) } catch (_: Throwable) { return }
    native(m)
  }

  override fun wake() {
    rune?.wake()
  }

  /**
   * Once per process: the log, the bundled files, the engine and the JS. From the first activity's
   * `onCreate`, or with no activity (`intent` null) when a notification's action button needs the
   * JS while the app is closed; an activity opened later shows that same engine and JS. False when
   * they are already running (a recreated or relaunched activity).
   */
  fun boot(ctx: Context, intent: Intent?): Boolean {
    if (booted) return false
    booted = true
    appContext = ctx.applicationContext
    AppLog.open(appContext)
    Diagnostics.start(appContext)
    mark("boot.start")
    SecureValues.init(appContext)
    Pickers.init(appContext)
    // Before any JS reads the storage: what the app this one replaced left (once).
    LegacyMigration.run(appContext)
    val res = Resources.extract(appContext)
    mark("extract.done")
    // Scan bundled fonts off the main thread: NativeFields only needs them once JS creates a field.
    AppFonts.registerAsync(File(res, "fonts"))
    HostZone.watch(appContext)
    Engine.nativeInit(this, appContext)
    mark("engine.init")
    val dm = appContext.resources.displayMetrics
    val stellaEnv = HashMap<String, Any?>()
    // Settings from the launching intent (adb's `-e STELLA_…`): development builds only, since any
    // app or web link can start this exported activity with extras.
    if (BuildConfig.STELLA_DEV) intent?.extras?.let { ex -> for (k in ex.keySet()) if (k.startsWith("STELLA_")) stellaEnv[k] = ex.get(k)?.toString() }
    traceNative = stellaEnv["STELLA_TRACE_NATIVE"] == "true"
    devEnv = HashMap(stellaEnv)
    forceHot = stellaEnv["STELLA_FORCE_HOT"] == "1"
    val docs = File(appContext.filesDir, "Documents").also { it.mkdirs() }
    // The baked app.js, or a newer over-the-air one built for this binary (checked, on trial).
    val launch = Ota.launchBundle(appContext.noBackupFilesDir, res, appContext.assets, stellaEnv, intent != null)
    val dir = launch.dir
    val ota = launch.info
    Ota.fallBack = { reload(baked = true) }
    Diagnostics.bundle(ota)
    bootEnv = hashMapOf(
      "resources" to res.path,
      "bundle" to dir.path,
      "ota" to ota,
      "documents" to docs.path,
      "caches" to appContext.cacheDir.path,
      "tmp" to File(appContext.cacheDir, "tmp").also { it.mkdirs() }.path,
      "platform" to "android",
      "musicOverlap" to true,
      "subtargetAtlasUpdates" to true,
      "runePageV1" to true,
      "osVersion" to Build.VERSION.RELEASE,
      "model" to Build.MODEL,
      "scale" to dm.density.toDouble(),
      "width" to (dm.widthPixels / dm.density).toDouble(),
      "height" to (dm.heightPixels / dm.density).toDouble(),
      "dark" to dark,
      "processStartMs" to processStartMs,
      "locale" to Locale.getDefault().toLanguageTag(),
      "userAgent" to userAgent,
      "args" to ArrayList<String>(),
      "env" to stellaEnv,
      // Password fields show dots here (NativeFields): JS that hides them itself on older binaries leaves it to them.
      "secureDots" to true,
    )
    script = launch.script
    val runtime = JSRuntime(appContext)
    runtime.onAppCommand = { command(it) }
    js = runtime
    runtime.start(script, bootEnv)
    Ota.started()
    if (intent == null) {
      // Started without a window: the JS runs as a hidden page until an activity shows it.
      visible = false
      runtime.deliver(JSONObject().put("t", "app.visible").put("visible", false).toString())
    }
    return true
  }

  /**
   * Starts the app's JS again in a fresh runtime, as iOS's `App.reload()` does: after a switch to
   * another server, whose address the bundle reads as it starts, or the error screen's Reload.
   * The engine and the window stay. The old runtime is stopped first, then the engine clears what
   * it left in the tree; the new one numbers its elements from `reloads` × 10⁸ (`env.reloads`).
   * `baked`: the baked bundle in place of an over-the-air one that failed (Ota). An over-the-air
   * bundle's JS is read and checked again for this start (Ota.reloadScript), never taken from its
   * path unchecked; if it no longer checks out, the baked bundle starts instead.
   */
  private fun reload(baked: Boolean = false) {
    val old = js ?: return
    old.onAppCommand = null
    old.stop()
    Engine.nativeResetTree()
    rune?.contentReset()
    reloads += 1
    NativeFields.removeAll()
    NativeWebViews.removeAll()
    VoicePeer.handle(JSONObject().put("cmd", "voice.close"))
    val next = JSRuntime(appContext)
    next.onAppCommand = { command(it) }
    js = next
    val ota = if (baked) null else Ota.reloadScript()
    if (ota != null) script = ota
    if (baked || (ota == null && script.bytes != null)) {
      val res = File(bootEnv["resources"] as String)
      script = Ota.Script(File(res, "app.js"), null, null)
      @Suppress("UNCHECKED_CAST")
      val info = HashMap(bootEnv["ota"] as? Map<String, Any?> ?: emptyMap())
      info["source"] = "baked"
      Ota.bakedJsVersion?.let { info["jsVersion"] = it.toDouble() }
      info.remove("bundleId")
      bootEnv = HashMap(bootEnv).apply { put("bundle", res.path); put("ota", info) }
      Diagnostics.bundle(info)
    }
    val env = HashMap(bootEnv)
    env["reloads"] = reloads
    env["dark"] = dark
    // A dev sign-in's one-time token was spent by the first run.
    @Suppress("UNCHECKED_CAST")
    (env["env"] as? Map<String, Any?>)?.let { env["env"] = HashMap(it).apply { remove("STELLA_OTT") } }
    AppLog.write("info", "reloading the JS ($reloads)")
    next.start(script, env)
    rune?.wake()
  }

  /** The app came on screen or left it (the activity's onStart / onStop), as iOS's RuneView reports it. */
  fun setVisible(on: Boolean) {
    if (on == visible) return
    visible = on
    visibilityEpoch += 1
    // Only the video with sound that plays goes on behind the app, sound only (Videos.kt).
    if (on) Videos.appReturned() else Videos.appLeft()
    Pip.changed()
    js?.deliver(JSONObject().put("t", "app.visible").put("visible", on).toString())
    Ota.setOnScreen(on)
  }

  /** Purges freed native heap pages after V8 compaction only if the app is still in the same background epoch. */
  fun purgeBackgroundIfEpoch(epoch: Long) {
    if (visible || epoch != visibilityEpoch || host == 0L) return
    Engine.nativeRest(host, true)
  }

  fun onHostReady(view: RuneView) {
    val h = view.host
    Engine.nativeSafeArea(h, safeArea[0], safeArea[1], safeArea[2], safeArea[3])
    Engine.nativeKeyboard(h, keyboard)
    pushAccessibility()
  }

  fun pushAccessibility() {
    val a = activity ?: return
    val h = rune?.host ?: return
    if (h == 0L) return
    val scale = Settings.Global.getFloat(a.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    Engine.nativeAccessibility(h, false, false, scale == 0f)
    Engine.nativeTextScale(h, a.resources.configuration.fontScale)
    rune?.accessibility?.sync()
    rune?.wake()
  }

  /** Messages from the engine for the native side (main thread). */
  fun native(m: JSONObject) {
    if (BuildConfig.STELLA_DEV && traceNative && m.optString("t") != "webDriveMedia") AppLog.write("debug", "native ${m.toString().take(300)}")
    when (m.optString("t")) {
      "field", "place", "hideField", "fieldGone", "setText", "select", "focusField", "blurField" -> NativeFields.handle(m)
      "web", "webPlace", "webHide", "webCuts", "webGone", "webEval", "webLoad", "webDriveMedia" -> NativeWebViews.handle(m)
      "haptic" -> haptic(m.optString("kind"))
      "a11yDirty" -> rune?.accessibility?.dirty()
      "cmd" -> command(m)
      "colorScheme" -> {
        val a = activity ?: return
        if (Build.VERSION.SDK_INT >= 31) {
          val mode = when {
            !m.has("dark") || m.isNull("dark") -> UiModeManager.MODE_NIGHT_AUTO
            m.optBoolean("dark") -> UiModeManager.MODE_NIGHT_YES
            else -> UiModeManager.MODE_NIGHT_NO
          }
          a.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(mode)
        }
      }
    }
  }

  fun haptic(kind: String) {
    val v = rune ?: return
    val k = kind.lowercase()
    val c = when {
      k.contains("success") && Build.VERSION.SDK_INT >= 30 -> HapticFeedbackConstants.CONFIRM
      (k.contains("error") || k.contains("warning")) && Build.VERSION.SDK_INT >= 30 -> HapticFeedbackConstants.REJECT
      k.contains("selection") -> HapticFeedbackConstants.CLOCK_TICK
      k.contains("heavy") || k.contains("rigid") -> HapticFeedbackConstants.LONG_PRESS
      k.contains("light") || k.contains("soft") -> HapticFeedbackConstants.KEYBOARD_TAP
      else -> HapticFeedbackConstants.VIRTUAL_KEY
    }
    val done = v.performHapticFeedback(c)
    if (traceNative) AppLog.write("debug", "haptic '$kind' → feedback $c (${if (done) "played" else "off"})")
  }

  /**
   * Commands from TS (through the engine's `native` commands or `__native.post`). A request this
   * app doesn't handle (`{cmd, id}` from ui/native/app.ts's `phoneRequest`) is answered as
   * unsupported, so its caller moves on instead of waiting.
   */
  fun command(m: JSONObject) {
    if (Push.handle(m) || Mic.handle(m) || VoicePeer.handle(m) || WebSession.handle(m) || Pickers.handle(m) || Menus.handle(m) || Scanner.handle(m) || DeviceFilesGate.handle(m) || VideoPoster.handle(m) || PdfPages.handle(m) || FileThumbs.handle(m) || Playback.handle(m) || Videos.handle(m) || KeepAwake.handle(m)) return
    val a = activity
    val cmd = m.optString("cmd").ifEmpty { m.optString("t") }
    when (cmd) {
      "clipboard.writeText" -> Pickers.write(m.optString("text"), null)
      "clipboard.writeHTML" -> Pickers.write(m.optString("text"), m.optString("html").ifEmpty { null })
      "shell.openExternal", "openURL" -> openURL(a ?: return, m.optString("url").ifEmpty { return }, m.optBoolean("inApp", false))
      "share" -> share(a ?: return, m)
      "haptic" -> haptic(m.optString("kind").ifEmpty { m.optString("style") })
      "keyboard.dismiss" -> NativeFields.tapOutside()
      "app.setBadge" -> {}
      "app.reload" -> reload()
      "webview.colorScheme" -> {
        themeDark = m.optBoolean("dark")
        activity?.applySystemBars()
      }
      "bundle.failed" -> Ota.bundleFailed(m)
      "diag.owner" -> Diagnostics.setOwner(if (m.isNull("owner")) null else m.optString("owner"))
      "diag.snapshot" -> Diagnostics.snapshot(m.optString("reason"), m.optJSONArray("frames")?.let { a -> (0 until a.length()).map { a.optString(it) } })
      // Back with nothing left to close: leave the app as Android's own back does, keeping it alive (as React Native's).
      "app.background" -> a?.moveTaskToBack(true)
      "firstContent" -> {
        if (firstContentMs == 0.0) {
          // A newer bundle for the next launch, once this one is up (an OTA bundle checks after its trial).
          if (Ota.running == null) Handler(Looper.getMainLooper()).postDelayed({ Ota.check(true) }, 3000)
          firstContentMs = SystemClock.uptimeMillis() - processStartMs
          App.mark("content.sent")
          AppLog.write("info", String.format("first content %.1f ms after process start", firstContentMs))
        }
        // Not on screen until a frame shows it: the OTA trial counts from that frame (onContentDrawn).
        rune?.contentRendered()
      }
      "trace.mark" -> {
        if (BuildConfig.STELLA_DEV) mark(m.optString("name"))
      }
      "perf.start" -> {
        if (BuildConfig.STELLA_DEV) {
          val label = m.optString("label").ifEmpty { "run" }
          rune?.resetRecording()
          rune?.recording = true
          perfWallStartMs = SystemClock.elapsedRealtime()
          perfCpuStartMs = Process.getElapsedCpuTime()
          Engine.nativeTraceStart()
          js?.traceControl(label, true)
          rune?.wake()
        }
      }
      "perf.stop" -> {
        if (BuildConfig.STELLA_DEV) {
          val label = m.optString("label").ifEmpty { "run" }
          rune?.recording = false
          js?.traceControl(label, false)
          writePerf(label)
        }
      }
      else -> {
        AppLog.write("warn", "unknown app command $cmd")
        unsupported(m)
      }
    }
  }

  /** `{t:"phone.reply", id, ok:false, code:"unsupported"}` for a request (one with an id) nothing here answers. */
  private fun unsupported(m: JSONObject) {
    if (!m.has("id") || m.isNull("id")) return
    val reply = JSONObject().put("t", "phone.reply").put("id", m.get("id")).put("ok", false).put("error", "unsupported").put("code", "unsupported")
    js?.deliver(reply.toString())
  }

  /** A web page in a Custom Tab over the app when `inApp`, else whichever app handles the URL. */
  private fun openURL(a: MainActivity, url: String, inApp: Boolean) {
    val u = Uri.parse(url)
    try {
      // iOS's address for the app's page in Settings (UIApplication.openSettingsURLString), which
      // shared code opens to have a refused permission turned on: here, the app's App info page.
      if (u.scheme == "app-settings") {
        a.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", a.packageName, null)))
      } else if (inApp && (u.scheme == "http" || u.scheme == "https")) {
        CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(a, u)
      } else {
        a.startActivity(Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE))
      }
    } catch (e: Throwable) {
      AppLog.write("warn", "no app opens $url")
    }
  }

  /** The share sheet for text, a URL or a file (through the app's FileProvider). */
  private fun share(a: MainActivity, m: JSONObject) {
    val text = listOfNotNull(m.optString("text").ifEmpty { null }, m.optString("url").ifEmpty { null }).joinToString("\n")
    val path = m.optString("path").ifEmpty { null }
    val send = Intent(Intent.ACTION_SEND)
    if (path != null) {
      val file = File(path)
      val uri = try {
        FileProvider.getUriForFile(a, "${a.packageName}.files", file)
      } catch (e: Throwable) {
        AppLog.write("warn", "share: $path is outside the shareable folders")
        return
      }
      val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
      send.setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      send.clipData = android.content.ClipData.newRawUri(file.name, uri)
      if (text.isNotEmpty()) send.putExtra(Intent.EXTRA_TEXT, text)
    } else {
      if (text.isEmpty()) return
      send.setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
      m.optString("title").ifEmpty { null }?.let { send.putExtra(Intent.EXTRA_TITLE, it) }
    }
    a.startActivity(Intent.createChooser(send, m.optString("title").ifEmpty { null }))
  }

  private fun writePerf(label: String) {
    val r = rune ?: return
    val times = r.frameTimes
    val gaps = JSONArray()
    for (i in 1 until times.size) gaps.put((times[i] - times[i - 1]) * 1000)
    val cpu = JSONArray()
    for (c in r.frameCpuUs) cpu.put(c / 1000)
    val mem = android.os.Debug.MemoryInfo().also { android.os.Debug.getMemoryInfo(it) }
    val wallMs = SystemClock.elapsedRealtime() - perfWallStartMs
    val procCpuMs = Process.getElapsedCpuTime() - perfCpuStartMs
    val engineJson = try { JSONObject(String(Engine.nativeTraceStop(), Charsets.UTF_8)) } catch (_: Throwable) { null }
    val accountJson = if (host != 0L) try { JSONObject(String(Engine.nativeAccount(host), Charsets.UTF_8)) } catch (_: Throwable) { null } else null
    val obj = JSONObject()
      .put("label", label)
      .put("frames", times.size)
      .put("gapsMs", gaps)
      .put("cpuMs", cpu)
      .put("wallMs", wallMs)
      .put("processCpuMs", procCpuMs)
      .put("pssMB", mem.totalPss / 1024.0)
      .put("nativeHeapMB", mem.nativePrivateDirty / 1024.0)
      .put("javaHeapMB", mem.dalvikPrivateDirty / 1024.0)
      .put("otherPrivateMB", mem.otherPrivateDirty / 1024.0)
    if (engineJson != null) obj.put("engine", engineJson)
    if (accountJson != null) obj.put("account", accountJson)
    val f = File(appContext.filesDir, "perf-$label.json")
    f.writeText(obj.toString())
    AppLog.write("info", "perf $label: ${times.size} frames → ${f.name}")
  }
}

class MainActivity : ComponentActivity() {
  /** The activity's content: the Rune view, the native fields and web views, and Picture in Picture's cover (Pip.kt). */
  internal lateinit var root: FrameLayout
  internal lateinit var rune: RuneView

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    App.activity = this
    KeepAwake.attach(this)
    Pickers.register(this)
    Push.registerActivity(this)
    Mic.registerActivity(this)
    // Edge to edge: the engine draws under the status and navigation bars and the cutout, and
    // lays out by the insets below. Android 15+ does this for every app targeting it; before 15
    // the window opts in here, and the theme (values/themes.xml) makes the bars transparent. No
    // bar colours from code: Android 15 deprecates those calls and they do nothing there.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      @Suppress("DEPRECATION")
      window.setDecorFitsSystemWindows(false)
    }
    App.dark = isDark(resources.configuration)
    // The engine and the JS start with the process; a recreated activity finds them running.
    val firstBoot = App.boot(this, intent)

    root = FrameLayout(this)
    root.isFocusableInTouchMode = true
    root.setBackgroundColor(if (App.dark) Color.BLACK else Color.WHITE)
    rune = RuneView(this) { App.dark }
    root.addView(rune, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    setContentView(root)
    applySystemBars()
    App.rune = rune
    // The text fields a previous activity showed move into this one.
    NativeFields.attach(root)
    NativeWebViews.attach(root)
    VoicePeer.attach(root)

    root.setOnApplyWindowInsetsListener { _, insets ->
      val d = resources.displayMetrics.density
      val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
      App.safeArea = floatArrayOf(bars.top / d, bars.right / d, bars.bottom / d, bars.left / d)
      val imeDp = insets.getInsets(WindowInsets.Type.ime()).bottom / d
      App.keyboard = imeDp
      val h = rune.host
      if (h != 0L && App.surfaceView === rune) {
        Engine.nativeSafeArea(h, App.safeArea[0], App.safeArea[1], App.safeArea[2], App.safeArea[3])
        if (rune.keyboardMoving) {
          Engine.nativeKeyboardTarget(h, imeDp)
        } else {
          Engine.nativeKeyboard(h, imeDp)
        }
        rune.wake()
      }
      insets
    }

    // Pixel-locked IME animation (API 30+): drives `sme_keyboard_frame` on every animation frame
    // while `sme_keyboard` receives the final target height once on `onStart`, matching iOS
    // `KeyboardWatch` so the composer and chat glide 1:1 with the Android keyboard instead of jumping.
    val activeImeAnims = HashSet<WindowInsetsAnimation>()
    rune.onKeyboardFallback = {
      val d = resources.displayMetrics.density
      val settled = (root.rootWindowInsets?.getInsets(WindowInsets.Type.ime())?.bottom ?: 0) / d
      App.keyboard = settled
      val h = rune.host
      if (h != 0L && App.surfaceView === rune) {
        Engine.nativeKeyboard(h, settled)
      }
    }
    root.setWindowInsetsAnimationCallback(object : WindowInsetsAnimation.Callback(WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
      override fun onPrepare(animation: WindowInsetsAnimation) {
        if ((animation.typeMask and WindowInsets.Type.ime()) != 0) {
          activeImeAnims.add(animation)
          rune.keyboardMoving = true
        }
      }

      override fun onStart(animation: WindowInsetsAnimation, bounds: WindowInsetsAnimation.Bounds): WindowInsetsAnimation.Bounds {
        if ((animation.typeMask and WindowInsets.Type.ime()) != 0) {
          activeImeAnims.add(animation)
          rune.keyboardMoving = true
          rune.onKeyboardAnimationStart()
          val d = resources.displayMetrics.density
          val visible = root.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) ?: (bounds.upperBound.bottom > 0)
          val target = if (visible) bounds.upperBound.bottom / d else 0f
          App.keyboard = target
          val h = rune.host
          if (h != 0L && App.surfaceView === rune) {
            Engine.nativeKeyboardTarget(h, target)
          }
        }
        return bounds
      }

      override fun onProgress(insets: WindowInsets, runningAnimations: MutableList<WindowInsetsAnimation>): WindowInsets {
        var imeAnim = false
        for (a in runningAnimations) {
          if ((a.typeMask and WindowInsets.Type.ime()) != 0) {
            imeAnim = true
            break
          }
        }
        if (imeAnim) {
          val d = resources.displayMetrics.density
          val live = insets.getInsets(WindowInsets.Type.ime()).bottom / d
          val h = rune.host
          if (h != 0L && App.surfaceView === rune) {
            Engine.nativeKeyboardFrame(h, live)
            rune.stepKeyboardFrame()
          }
        }
        return insets
      }

      override fun onEnd(animation: WindowInsetsAnimation) {
        if ((animation.typeMask and WindowInsets.Type.ime()) != 0) {
          activeImeAnims.remove(animation)
          if (activeImeAnims.isNotEmpty()) return
          rune.onKeyboardAnimationEnd()
          val d = resources.displayMetrics.density
          val settled = (root.rootWindowInsets?.getInsets(WindowInsets.Type.ime())?.bottom ?: 0) / d
          App.keyboard = settled
          val h = rune.host
          if (h != 0L && App.surfaceView === rune) {
            Engine.nativeKeyboard(h, settled)
            rune.wake()
          }
        }
      }
    })

    rune.onFirstFrame = {
      if (App.firstFrameMs == 0.0) {
        App.firstFrameMs = SystemClock.uptimeMillis() - App.processStartMs
        App.mark("frame.first")
        AppLog.write("info", String.format("first frame %.1f ms after process start", App.firstFrameMs))
      }
    }
    rune.onContentDrawn = {
      if (App.contentDrawnMs == 0.0) {
        App.contentDrawnMs = SystemClock.uptimeMillis() - App.processStartMs
        App.mark("content.drawn")
        AppLog.write("info", String.format("first content drawn %.1f ms after process start", App.contentDrawnMs))
        Diagnostics.contentShown()
      }
      Ota.contentVisible()
    }
    // A recreated activity's view: the JS sent its first content to the one before.
    if (App.firstContentMs > 0) rune.contentRendered()
    if (!firstBoot) AppLog.write("info", "activity recreated; showing the running engine and JS again")

    // Opened by a link (a computer's pairing QR code): TS hears it once the bundle has run. A
    // recreated activity carries the intent its first one already delivered.
    if (savedInstanceState == null && !Push.opened(this, intent)) {
      intent?.data?.let { u -> if (!(BuildConfig.STELLA_DEV && u.host == "debug") && !isStaleCallback(u)) App.js?.deliver(JSONObject().put("t", "open-url").put("url", u.toString()).toString()) }
    }
    // Back goes to TS, which closes what is on top (a menu or dialog, a drawer, a full-screen view),
    // returns to the Chat tab, or asks to leave (`app.background`).
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        App.js?.deliver(JSONObject().put("t", "phone.back").toString())
      }
    })
    if (BuildConfig.STELLA_DEV) DebugDriver.start(this)
    Pip.attach(this)
  }

  // Picture in Picture for a playing video (Pip.kt).
  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    Pip.userLeaving(this)
  }

  @androidx.annotation.RequiresApi(Build.VERSION_CODES.S)
  override fun onPictureInPictureUiStateChanged(pipState: PictureInPictureUiState) {
    super.onPictureInPictureUiStateChanged(pipState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM && pipState.isTransitioningToPip) Pip.transitioning(this)
  }

  override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    Pip.modeChanged(this, isInPictureInPictureMode)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val d = isDark(newConfig)
    if (d != App.dark) {
      App.dark = d
      root.setBackgroundColor(if (d) Color.BLACK else Color.WHITE)
      if (rune.host != 0L) Engine.nativeSetDark(rune.host, d)
      rune.wake()
    }
    applySystemBars()
    App.pushAccessibility()
  }

  override fun onStart() {
    super.onStart()
    // Recreated inside Picture in Picture, the cover is up and the view stays in the background.
    if (!Pip.covers(this)) rune.enterForeground()
    App.setVisible(true)
  }

  /** A web session's hand-back with no session waiting (the app was restarted meanwhile): nothing to give it to. */
  private fun isStaleCallback(u: Uri) = u.scheme == "stella-mobile" && u.host == "turnstile"

  override fun onStop() {
    // A Picture in Picture window that just closed was dismissed (before the app hears it left).
    Pip.stopped(this)
    // An activity being recreated comes straight back: the app never left the screen.
    if (!isChangingConfigurations) {
      WebSession.appLeft()
      rune.enterBackground()
      App.setVisible(false)
      val bgEpoch = App.visibilityEpoch
      App.js?.onMemoryPressure { App.purgeBackgroundIfEpoch(bgEpoch) }
    }
    super.onStop()
  }

  @Suppress("DEPRECATION")
  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (level >= TRIM_MEMORY_UI_HIDDEN) {
      rune.memoryLow()
      App.js?.onMemoryPressure()
    }
  }

  @Suppress("DEPRECATION")
  override fun onLowMemory() {
    super.onLowMemory()
    rune.memoryLow()
    App.js?.onMemoryPressure()
  }

  override fun onResume() {
    super.onResume()
    App.pushAccessibility()
    WebSession.appReturned()
    Pip.resumed(this)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (Push.opened(this, intent)) return
    val u = intent.data ?: return
    if (BuildConfig.STELLA_DEV && DebugDriver.handle(u)) return
    if (WebSession.callback(u) || isStaleCallback(u)) return
    App.js?.deliver(JSONObject().put("t", "open-url").put("url", u.toString()).toString())
  }

  override fun onDestroy() {
    // The engine, its host and the JS belong to the process and stay; the view's surface has
    // already left the host (surfaceDestroyed). The next activity draws them again.
    if (App.activity === this) App.activity = null
    if (App.rune === rune) App.rune = null
    // Nothing that outlives the activity keeps it: its pickers' contracts and its text fields go.
    Pickers.detach(this)
    NativeFields.detach(root)
    NativeWebViews.detach(root)
    VoicePeer.detach(root)
    Pip.detach(this)
    super.onDestroy()
  }

  /** Dark status and navigation bar icons over a light app, light ones over a dark app (the bars are transparent). */
  fun applySystemBars() {
    val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
    window.insetsController?.setSystemBarsAppearance(if (App.uiDark) 0 else light, light)
  }

  private fun isDark(c: Configuration) = (c.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
}

/** The APK's assets (app.js, fonts, images) as files, which the JS side and the engine read by path. */
object Resources {
  fun extract(a: Context): File {
    val apk = File(a.applicationInfo.sourceDir)
    val stamp = "${apk.length()}:${apk.lastModified()}"
    val dir = File(a.filesDir, "res")
    val mark = File(dir, ".stamp")
    if (mark.isFile && mark.readText() == stamp) return dir
    dir.deleteRecursively()
    copy(a, "", dir)
    mark.writeText(stamp)
    return dir
  }

  private fun copy(a: Context, path: String, to: File) {
    val list = a.assets.list(path) ?: return
    if (list.isEmpty()) {
      to.parentFile?.mkdirs()
      a.assets.open(path).use { input -> to.outputStream().use { input.copyTo(it, 65536) } }
      return
    }
    to.mkdirs()
    for (name in list) {
      if (path.isEmpty() && (name == "images" || name == "webkit" || name == "geoid_map" || name == "hyph-data")) continue
      copy(a, if (path.isEmpty()) name else "$path/$name", File(to, name))
    }
  }
}
