package com.stella.rune

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

/**
 * Dictation's microphone, as ios/StellaRune/Mic.swift: `AudioRecord` at 16 kHz mono PCM16, the
 * frames desktop dictation records. `mic.start {gen}` answers once the recorder runs (after the
 * permission prompt the first time) or with why it can't (`denied`, `failed`, `superseded`); audio
 * then arrives as `phone.mic {gen, kind:"audio", pcm}` (base64), and `mic.stop` ends the generation
 * with `kind:"ended"` once the audio said before the stop is in hand.
 *
 * The recorder opens on its own thread (never the one the app draws on) and a reader thread
 * delivers ~40 ms at a time. Live voice (VoicePeer) takes the microphone with `holdForVoice`.
 *
 * While it records, MicService (a foreground service of type `microphone`, with its notification)
 * keeps the microphone and network Stella's when the app leaves the screen. When the system gives
 * the microphone to someone else (a call, another app recording) Android silences this recorder
 * rather than stopping it: that ends dictation as `failed`, and the UI keeps and transcribes what
 * was said up to then.
 */
object Mic {
  private const val RATE = 16_000
  /** Samples per delivery: 40 ms, about what iOS's tap hands over. */
  private const val CHUNK = RATE / 25
  private const val SETTINGS_HINT = "Stella can't use the microphone. Turn it on in Settings › Apps › Stella › Permissions."

  private val main = Handler(Looper.getMainLooper())
  private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "stella.mic").apply { priority = Thread.MAX_PRIORITY } }
  private var permission: ActivityResultLauncher<String>? = null
  private val permissionWaiters = mutableListOf<(Boolean) -> Unit>()

  // Main thread.
  private var gen = 0
  private var running = false
  private var live = false
  private var record: AudioRecord? = null
  /** True while dictation records (main thread). */
  val isRecording get() = running

  private var watching: AudioManager.AudioRecordingCallback? = null
  private var modeWatch: AudioManager.OnModeChangedListener? = null

  /** The generation the reader delivers for (0: none), and when a stop asked for the rest (elapsed ns, 0: none). */
  @Volatile private var readGen = 0
  @Volatile private var stopAt = 0L

  /** From MainActivity.onCreate: the permission request has to be registered before the activity starts. */
  fun registerActivity(a: ComponentActivity) {
    permission = a.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val waiters = permissionWaiters.toList()
      permissionWaiters.clear()
      for (w in waiters) w(granted)
    }
  }

  fun handle(m: JSONObject): Boolean {
    when (m.optString("cmd")) {
      "mic.start" -> start(m, m.optInt("gen"))
      "mic.stop" -> {
        stop(m.optInt("gen"))
        reply(m, null)
      }
      "mic.permission" -> reply(m, JSONObject().put("status", status(App.appContext)))
      // AudioRecord opens in a few milliseconds: nothing to warm.
      "mic.prewarm" -> {}
      else -> return false
    }
    return true
  }

  fun granted(ctx: Context) = ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  private fun status(ctx: Context): String = when {
    granted(ctx) -> "granted"
    ctx.getSharedPreferences("stella-mic", Context.MODE_PRIVATE).getBoolean("asked", false) -> "denied"
    else -> "undetermined"
  }

  /**
   * The microphone permission, asking once if it can: `done(granted, message)`. Android stops
   * showing the prompt after the person refuses it twice (or chose "Don't allow" for good), so a
   * refusal without a prompt points at Settings.
   */
  fun ensurePermission(done: (Boolean, String?) -> Unit) {
    val ctx = App.appContext
    if (granted(ctx)) return done(true, null)
    val a = App.activity
    val launcher = permission
    if (a == null || launcher == null) return done(false, SETTINGS_HINT)
    ctx.getSharedPreferences("stella-mic", Context.MODE_PRIVATE).edit().putBoolean("asked", true).apply()
    val asked = SystemClock.uptimeMillis()
    permissionWaiters.add { ok ->
      when {
        ok && granted(ctx) -> done(true, null)
        // Answered without a prompt (in well under a human's reaction): Android won't ask again.
        SystemClock.uptimeMillis() - asked < 400 || !a.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> done(false, SETTINGS_HINT)
        else -> done(false, "Stella needs the microphone to hear you.")
      }
    }
    if (permissionWaiters.size == 1) {
      try {
        launcher.launch(Manifest.permission.RECORD_AUDIO)
      } catch (t: Throwable) {
        AppLog.write("warn", "mic: permission request failed: ${t.message}")
        val waiters = permissionWaiters.toList()
        permissionWaiters.clear()
        for (w in waiters) w(false)
      }
    }
  }

  /** Live voice takes the microphone: a running dictation ends first. */
  fun holdForVoice() {
    if (running) finish("ended")
  }

  private fun start(m: JSONObject, g: Int) {
    if (running) finish("ended")
    // A clip playing (Playback.kt) would be recorded too.
    Playback.pauseAll()
    gen = g
    ensurePermission { ok, message ->
      if (gen != g) return@ensurePermission fail(m, "Another dictation started.", "superseded")
      if (!ok) return@ensurePermission fail(m, message ?: SETTINGS_HINT, "denied")
      if (Rtc.active) return@ensurePermission fail(m, "The microphone is in use.", "busy")
      begin(m, g)
    }
  }

  @SuppressLint("MissingPermission")
  private fun begin(m: JSONObject, g: Int) {
    val stand = standIn()
    worker.execute {
      val t0 = SystemClock.uptimeMillis()
      var r: AudioRecord? = null
      try {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) throw IllegalStateException("There's no microphone.")
        r = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, CHUNK * 2 * 4))
        if (r.state != AudioRecord.STATE_INITIALIZED) throw IllegalStateException("The microphone is in use.")
        r.startRecording()
        if (r.recordingState != AudioRecord.RECORDSTATE_RECORDING) throw IllegalStateException("The microphone is in use.")
        val opened = r
        AppLog.write("info", "[mic] started in ${SystemClock.uptimeMillis() - t0} ms")
        main.post {
          if (gen != g || Rtc.active) {
            closeLater(opened)
            return@post fail(m, "Another dictation started.", "superseded")
          }
          record = opened
          running = true
          live = false
          stopAt = 0
          readGen = g
          // packages/mobile keeps the screen awake while it records (`keepAwake`).
          App.activity?.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          read(opened, g, stand)
          MicService.start(App.appContext)
          watchForTakeover(opened, g)
          reply(m, JSONObject().put("sampleRate", RATE))
        }
      } catch (t: Throwable) {
        r?.let { closeLater(it) }
        main.post { fail(m, "The microphone could not be opened: ${t.message}", if (gen == g) "failed" else "superseded") }
      }
    }
  }

  /** The reader: blocks on the recorder, sends each chunk, and ends with the first chunk read after a stop. */
  private fun read(r: AudioRecord, g: Int, stand: ShortArray?) {
    Thread({
      val buf = ShortArray(CHUNK)
      val bytes = ByteBuffer.allocate(CHUNK * 2).order(ByteOrder.LITTLE_ENDIAN)
      var at = 0
      while (readGen == g) {
        val n = r.read(buf, 0, CHUNK)
        if (readGen != g) break
        if (n < 0) {
          main.post { if (running && gen == g) finish("failed", "The microphone stopped.") }
          break
        }
        if (n == 0) continue
        if (stand != null) {
          for (i in 0 until n) buf[i] = if (at + i < stand.size) stand[at + i] else 0
          at += n
        }
        bytes.clear()
        for (i in 0 until n) bytes.putShort(buf[i])
        val pcm = Base64.encodeToString(bytes.array(), 0, n * 2, Base64.NO_WRAP)
        // A read finishing after the stop holds everything said before it.
        val covers = stopAt != 0L && SystemClock.elapsedRealtimeNanos() >= stopAt
        main.post {
          if (!running || gen != g) return@post
          if (!live) {
            live = true
            event(JSONObject().put("gen", g).put("kind", "live"))
          }
          event(JSONObject().put("gen", g).put("kind", "audio").put("pcm", pcm))
          if (covers) finish("ended")
        }
        if (covers) break
      }
      closeLater(r)
    }, "stella.mic.read").apply { priority = Thread.MAX_PRIORITY }.start()
  }

  private fun closeLater(r: AudioRecord) {
    worker.execute {
      try { r.stop() } catch (_: Throwable) {}
      r.release()
    }
  }

  private fun stop(g: Int) {
    if (!running || g != gen) return
    if (stopAt == 0L) stopAt = SystemClock.elapsedRealtimeNanos()
    if (!live) return finish("ended")
    // The reader sends what it holds with its next read (≤ 40 ms); this covers a recorder that stalls.
    main.postDelayed({ if (running && gen == g) finish("ended") }, 250)
  }

  /** The notification's Stop (MicService): ends this dictation as the composer's check does. */
  fun stopFromNotification() {
    main.post { if (running) stop(gen) }
  }

  /** The system handing the microphone to a call or another app (it silences this recorder) ends dictation. */
  private fun watchForTakeover(r: AudioRecord, g: Int) {
    val am = App.appContext.getSystemService(AudioManager::class.java) ?: return
    val session = r.audioSessionId
    val cb = object : AudioManager.AudioRecordingCallback() {
      override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
        if (!running || gen != g) return
        val mine = configs.firstOrNull { it.clientAudioSessionId == session } ?: return
        if (mine.isClientSilenced) finish("failed", "Another app took the microphone.")
      }
    }
    am.registerAudioRecordingCallback(cb, main)
    watching = cb
    if (Build.VERSION.SDK_INT >= 31) {
      val ml = AudioManager.OnModeChangedListener { mode ->
        val call = mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_CALL_SCREENING ||
          mode == AudioManager.MODE_CALL_REDIRECT || mode == AudioManager.MODE_COMMUNICATION_REDIRECT ||
          // Stella's own live voice ends dictation before it takes the line (holdForVoice).
          mode == AudioManager.MODE_IN_COMMUNICATION
        if (call) main.post { if (running && gen == g) finish("failed", "A call took the microphone.") }
      }
      am.addOnModeChangedListener(worker, ml)
      modeWatch = ml
    }
  }

  private fun unwatch() {
    val am = App.appContext.getSystemService(AudioManager::class.java) ?: return
    watching?.let { am.unregisterAudioRecordingCallback(it) }
    watching = null
    if (Build.VERSION.SDK_INT >= 31) modeWatch?.let { am.removeOnModeChangedListener(it) }
    modeWatch = null
  }

  private fun finish(reason: String, message: String? = null) {
    val g = gen
    val wasRunning = running
    running = false
    readGen = 0
    unwatch()
    if (wasRunning) MicService.stop(App.appContext)
    // Wakes a reader blocked in read(); it releases the recorder as it leaves.
    record?.let { r -> try { r.stop() } catch (_: Throwable) {} }
    record = null
    App.activity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    if (wasRunning) AppLog.write("info", "[mic] $reason${if (message != null) ": $message" else ""}")
    val ev = JSONObject().put("gen", g).put("kind", reason)
    if (message != null) ev.put("message", message)
    event(ev)
  }

  /**
   * Dev builds can stand a recording in for the room (`STELLA_MIC_FILE`, a 16-bit PCM WAV; a
   * relative path is in the app's files): the recorder still runs, and its frames are swapped for
   * the file's at the same pace.
   */
  private fun standIn(): ShortArray? {
    if (!BuildConfig.STELLA_DEV) return null
    val path = App.devEnv["STELLA_MIC_FILE"]?.toString()?.ifEmpty { null } ?: return null
    val f = File(path).let { if (it.isAbsolute) it else File(App.appContext.filesDir, path) }
    return try { wav16k(f.readBytes()) } catch (t: Throwable) {
      AppLog.write("warn", "[mic] STELLA_MIC_FILE unreadable: ${t.message}")
      null
    }
  }

  /** A 16-bit PCM WAV as 16 kHz mono samples (channels averaged, other rates resampled linearly). */
  private fun wav16k(b: ByteArray): ShortArray {
    val bb = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
    var channels = 1
    var rate = RATE
    var bits = 16
    var p = 12
    while (p + 8 <= b.size) {
      val id = String(b, p, 4, Charsets.US_ASCII)
      val size = bb.getInt(p + 4)
      if (id == "fmt ") {
        channels = bb.getShort(p + 10).toInt()
        rate = bb.getInt(p + 12)
        bits = bb.getShort(p + 22).toInt()
      } else if (id == "data") {
        require(bits == 16) { "only 16-bit PCM WAV" }
        val frames = minOf(size, b.size - p - 8) / (2 * channels)
        val mono = ShortArray(frames) { i ->
          var sum = 0
          for (c in 0 until channels) sum += bb.getShort(p + 8 + (i * channels + c) * 2)
          (sum / channels).toShort()
        }
        if (rate == RATE) return mono
        val out = ShortArray((frames.toLong() * RATE / rate).toInt())
        for (i in out.indices) {
          val x = i.toDouble() * rate / RATE
          val j = x.toInt()
          val f = x - j
          val a = mono[minOf(j, frames - 1)]
          val c = mono[minOf(j + 1, frames - 1)]
          out[i] = (a + (c - a) * f).toInt().toShort()
        }
        return out
      }
      p += 8 + size + (size and 1)
    }
    throw IllegalArgumentException("no data chunk")
  }

  private fun event(e: JSONObject) {
    App.js?.deliver(e.put("t", "phone.mic").toString())
  }

  private fun reply(m: JSONObject, value: Any?) {
    if (!m.has("id") || m.isNull("id")) return
    App.js?.deliver(JSONObject().put("t", "phone.reply").put("id", m.get("id")).put("ok", true).put("value", value ?: JSONObject.NULL).toString())
  }

  private fun fail(m: JSONObject, message: String, code: String) {
    if (!m.has("id") || m.isNull("id")) return
    App.js?.deliver(JSONObject().put("t", "phone.reply").put("id", m.get("id")).put("ok", false).put("error", message).put("code", code).toString())
  }
}
