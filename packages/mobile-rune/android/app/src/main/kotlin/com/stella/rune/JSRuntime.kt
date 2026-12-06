package com.stella.rune

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.caoccao.javet.annotations.V8Function
import com.caoccao.javet.enums.JavetPromiseRejectEvent
import com.caoccao.javet.enums.V8ValueType
import com.caoccao.javet.interop.V8Host
import com.caoccao.javet.interop.V8Runtime
import com.caoccao.javet.interop.executors.V8StringExecutor
import com.caoccao.javet.interop.options.V8RuntimeOptions
import com.caoccao.javet.values.V8Value
import com.caoccao.javet.values.primitive.V8ValueDouble
import com.caoccao.javet.values.primitive.V8ValueInteger
import com.caoccao.javet.values.primitive.V8ValueLong
import com.caoccao.javet.values.primitive.V8ValueString
import com.caoccao.javet.values.reference.V8ValueArrayBuffer
import com.caoccao.javet.values.reference.V8ValueFunction
import com.caoccao.javet.values.reference.V8ValueObject
import com.caoccao.javet.values.reference.V8ValueTypedArray
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Headers
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink
import okio.ByteString
import okio.ByteString.Companion.toByteString
import okio.source
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Stella's TS/JSX app runs in V8 (Javet) on its own thread, as React Native runs JS off the main
 * thread: React renders and commits there, and the main thread only draws. `__native` is the
 * whole surface the JS side reaches (js/natives.d.ts): the engine bridge (`push`), timers,
 * fetch, WebSocket, storage, crypto, logging and app commands; the web APIs are JS polyfills
 * (js/polyfills.ts). The counterpart of ios/StellaRune/JSRuntime.swift.
 */
class JSRuntime(private val context: Context) {
  private val thread = HandlerThread("stella-js", Process.THREAD_PRIORITY_DISPLAY)
  private val mainHandler = Handler(Looper.getMainLooper())
  private lateinit var handler: Handler
  private lateinit var v8: V8Runtime
  private lateinit var global: V8ValueObject
  private val timers = HashMap<Int, Runnable>()
  /** When each one-shot timer is due (`SystemClock.uptimeMillis`, the Looper's clock), for `fireDueTimers`. */
  private val oneShotDue = HashMap<Int, Long>()
  /** Earliest due timestamp in `oneShotDue` so `fireDueTimers()` is an O(1) no-op when nothing is due. */
  private var earliestOneShotDue = Long.MAX_VALUE
  /** Cached global JS entry points (`__runeEvent`, `__timerFire`, ...) to skip repeated V8 property lookups. */
  private val cachedFns = HashMap<String, V8ValueFunction>()
  /** Single serial background queue for ordered file writes (`writeFileLater` / `writeFile` / `removeFile`). */
  private val fileIo = Executors.newSingleThreadExecutor { r ->
    Thread(r, "stella-js-io").apply { priority = Thread.NORM_PRIORITY - 1; isDaemon = true }
  }
  private val pendingRejections = HashMap<Int, String>()
  private val storage = context.getSharedPreferences(STORAGE_PREFS, Context.MODE_PRIVATE)
  private val http = OkHttpClient.Builder()
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .pingInterval(30, TimeUnit.SECONDS)
    .addInterceptor { chain ->
      val r = chain.request()
      chain.proceed(if (r.header("User-Agent") == null) r.newBuilder().header("User-Agent", App.userAgent).build() else r)
    }
    .build()
  private val httpManual = http.newBuilder().followRedirects(false).followSslRedirects(false).build()
  // Cookies as a browser page at stella-app:// has them (ios/StellaRune/JSRuntime.swift does the
  // same): every backend is another origin, so only `credentials: "include"` sends or keeps them.
  // A stray cookie (a social sign-in's state cookie) otherwise trips the backend's origin check
  // on requests the web build makes cookie-free.
  private val cookieJar = StoredCookies.shared(context)
  private val httpCookies = http.newBuilder().cookieJar(cookieJar).build()
  private val httpCookiesManual = httpManual.newBuilder().cookieJar(cookieJar).build()
  private val calls = ConcurrentHashMap<Int, Call>()
  private val sockets = ConcurrentHashMap<Int, WebSocket>()
  private val random = SecureRandom()
  var onAppCommand: ((JSONObject) -> Unit)? = null
  /** How long the bundle took to evaluate, in ms. */
  var evalMs = 0.0
    private set
  /** Set once `stop()` has ended this runtime: nothing more reaches its JS. */
  @Volatile private var stopped = false

  /**
   * Runs `script`: an over-the-air bundle's `app.js` as Ota read and checked it for this start (its
   * bytes, never read again from the path), or the baked one, read here from the APK. V8's code
   * cache for it is used only under a seal for exactly these bytes (CodeCache).
   */
  fun start(script: Ota.Script, env: Map<String, Any?>) {
    thread.start()
    handler = Handler(thread.looper)
    val bundle = script.file
    // Read the bundle bytes and V8 bytecode cache in parallel with V8+ICU initialization so
    // MainActivity.onCreate() never blocks on V8 and SurfaceView/Vulkan init runs concurrently.
    val cacheDir = File(context.cacheDir, "v8-code-cache")
    var cacheFile: File? = null
    var sourceSha = ""
    val ioDone = CountDownLatch(1)
    var prefetchedSrc: String? = null
    var prefetchedCache: ByteArray? = null
    var prefetchErr: Throwable? = null
    Thread({
      try {
        // The baked bundle from the installed APK itself (stored uncompressed, so a direct read), not the
        // extracted copy in files/res, which the file bridge reaches.
        val bytes = script.bytes ?: context.assets.open("app.js").use { it.readBytes() }
        val sha = script.sha256 ?: CodeCache.sha256Hex(bytes)
        // Single UTF-8 String construction (~5x faster than File.readText()'s char stream).
        prefetchedSrc = String(bytes, Charsets.UTF_8)
        sourceSha = sha
        val f = File(cacheDir, "$sha-${BuildConfig.VERSION_CODE}.code")
        cacheFile = f
        prefetchedCache = CodeCache.read(f, sha)
      } catch (e: Throwable) {
        prefetchErr = e
      } finally {
        ioDone.countDown()
      }
    }, "stella-js-read").apply { isDaemon = true; start() }

    handler.post {
      val t0 = SystemClock.elapsedRealtimeNanos()
      // V8's Intl data (ICU), which it reads when its library loads (once per process: a reload's
      // runtime finds the library loaded).
      // From the baked resources: an over-the-air bundle's folder holds only its JS and assets.
      if (!v8Loaded) V8RuntimeOptions.V8_FLAGS.setIcuDataFile(File(env["resources"] as String, "icudtl.dat").path)
      v8Loaded = true
      v8 = V8Host.getV8I18nInstance().createV8Runtime()
      // V8 reports a rejection before an `await` or `.catch` later in the same turn handles it:
      // only those still unhandled once the turn is over are logged.
      v8.setPromiseRejectCallback { event, promise, value ->
        val id = try { promise?.identityHash ?: 0 } catch (_: Throwable) { 0 }
        when (event) {
          JavetPromiseRejectEvent.PromiseRejectWithNoHandler -> {
            pendingRejections[id] = describe(value)
            handler.post {
              pendingRejections.remove(id)?.let { AppLog.write("error", "unhandled rejection: $it") }
            }
          }
          JavetPromiseRejectEvent.PromiseHandlerAddedAfterReject -> pendingRejections.remove(id)
          else -> {}
        }
      }
      global = v8.globalObject
      install(env)
      val tRuntime = (SystemClock.elapsedRealtimeNanos() - t0) / 1e6
      App.mark("v8.ready")
      try {
        App.mark("js.read.start")
        ioDone.await()
        prefetchErr?.let { throw it }
        val src = prefetchedSrc ?: throw IOException("the bundle wasn't read")
        val cached = prefetchedCache
        App.mark("js.eval.start")
        val t1 = SystemClock.elapsedRealtimeNanos()
        var cacheHit = false
        if (cached != null) {
          try {
            V8StringExecutor(v8, src, cached).setResourceName(bundle.path).executeVoid()
            cacheHit = true
          } catch (e: Throwable) {
            AppLog.write("warn", "V8 code cache rejected (${e.message}); recompiling")
            cacheFile?.let { CodeCache.drop(it) }
          }
        }
        if (!cacheHit) {
          v8.getExecutor(src).setResourceName(bundle.path).compileV8Script(true).use { compiled ->
            compiled.executeVoid()
            val generated = try { compiled.cachedData } catch (_: Throwable) { null }
            val target = cacheFile
            if (generated != null && generated.isNotEmpty() && target != null) {
              Thread({
                CodeCache.write(target, sourceSha, generated)
              }, "stella-v8-cache").apply { isDaemon = true; start() }
            }
          }
        }
        evalMs = (SystemClock.elapsedRealtimeNanos() - t1) / 1e6
        cacheHotFunctions()
        App.mark("js.eval.end")
        AppLog.write("info", String.format("V8 runtime %.1f ms; bundle evaluated in %.1f ms (%d KB, sha256 %s, %s, cache=%s)", tRuntime, evalMs, src.length / 1024, sourceSha.take(12), if (script.bytes != null) "checked bytes" else "baked", if (cacheHit) "hit" else "miss"))
      } catch (e: Throwable) {
        AppLog.write("error", "bundle failed: ${e.message}")
        Ota.evaluationThrew(e.message ?: e.toString())
      }
    }
  }

  /**
   * Ends this runtime for a reload (`app.reload`, a switch to another server), as iOS's
   * `JSRuntime.stop()`: nothing more is delivered to its JS, its timers, requests and sockets
   * stop, V8 closes and its thread ends. Waits (briefly) for the JS thread to get there, so
   * whatever the old run sends the engine comes before the engine clears its tree.
   */
  fun stop() {
    if (stopped) return
    stopped = true
    val done = CountDownLatch(1)
    val posted = handler.post {
      for (r in timers.values) handler.removeCallbacks(r)
      timers.clear()
      oneShotDue.clear()
      earliestOneShotDue = Long.MAX_VALUE
      for (fn in cachedFns.values) try { fn.close() } catch (_: Throwable) {}
      cachedFns.clear()
      fileIo.shutdown()
      try { fileIo.awaitTermination(500, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
      for (c in calls.values) c.cancel()
      calls.clear()
      for (s in sockets.values) s.cancel()
      sockets.clear()
      http.dispatcher.executorService.shutdown()
      http.connectionPool.evictAll()
      if (::global.isInitialized) try { global.close() } catch (_: Throwable) {}
      if (::v8.isInitialized) try { v8.close() } catch (e: Throwable) { AppLog.write("warn", "closing V8: ${e.message}") }
      done.countDown()
      thread.quitSafely()
    }
    if (posted && !done.await(STOP_WAIT_MS, TimeUnit.MILLISECONDS)) AppLog.write("warn", "the old JS didn't stop within $STOP_WAIT_MS ms")
  }

  /** Dev builds' driver: runs `code` in the runtime; its errors go to the log. */
  fun evalDev(code: String) {
    if (!BuildConfig.STELLA_DEV) return
    perform { v8.getExecutor(code).setResourceName("driver.js").executeVoid() }
  }

  /** Dev builds: starts or stops the JS trace (js/trace.ts, installed by STELLA_TRACE=1). */
  fun traceControl(label: String, on: Boolean) {
    if (!BuildConfig.STELLA_DEV) return
    perform { call("__stellaTraceCtl", label, on) }
  }

  /** Fires Choreographer-synced `requestAnimationFrame` callbacks on the JS thread. */
  fun fireAnimationFrame(atMs: Double) {
    perform { call("__rafFire", atMs) }
  }

  /** Ask V8 to compact and return unused heap pages when backgrounded or under memory pressure. */
  fun onMemoryPressure(onDone: (() -> Unit)? = null) {
    if (stopped) return
    handler.post {
      if (stopped || !::v8.isInitialized) return@post
      try {
        v8.lowMemoryNotification()
      } catch (_: Throwable) {}
      onDone?.let { mainHandler.post(it) }
    }
  }

  /**
   * Runs `block` on the JS thread, after any one-shot timers already due (as iOS's JSRuntime.swift
   * does). A burst of socket or fetch events is queued ahead of the `setTimeout(0)`s the first of
   * them schedules (React's scheduler tasks), so without this each event's effects chain into the
   * next until React gives up ("Maximum update depth exceeded").
   */
  fun perform(block: () -> Unit) {
    if (stopped) return
    handler.post {
      if (stopped) return@post
      try {
        fireDueTimers()
        block()
      } catch (e: Throwable) {
        AppLog.write("error", "uncaught: ${e.message}")
      }
    }
  }

  /** Fires the one-shot timers due by now, oldest first, each as its own call, with zero allocations on the hot path. */
  private fun fireDueTimers() {
    if (oneShotDue.isEmpty()) return
    var now = SystemClock.uptimeMillis()
    if (now < earliestOneShotDue) return
    var budget = 64
    while (budget > 0 && oneShotDue.isNotEmpty()) {
      var bestId = -1
      var bestDue = Long.MAX_VALUE
      var nextMin = Long.MAX_VALUE
      for ((id, due) in oneShotDue) {
        if (due <= now) {
          if (due < bestDue || (due == bestDue && id < bestId)) {
            bestDue = due
            bestId = id
          }
        } else if (due < nextMin) {
          nextMin = due
        }
      }
      if (bestId < 0) {
        earliestOneShotDue = nextMin
        return
      }
      oneShotDue.remove(bestId)
      val r = timers.remove(bestId)
      if (r != null) {
        handler.removeCallbacks(r)
        call("__timerFire", bestId)
        budget -= 1
        now = SystemClock.uptimeMillis()
      }
    }
    var minDue = Long.MAX_VALUE
    for (due in oneShotDue.values) if (due < minDue) minDue = due
    earliestOneShotDue = minDue
  }

  private fun cacheHotFunctions() {
    for (name in HOT_FNS) {
      try {
        val v = global.get<V8Value>(name)
        if (v is V8ValueFunction) cachedFns[name] = v else try { v?.close() } catch (_: Throwable) {}
      } catch (_: Throwable) {}
    }
  }

  private fun describe(v: V8Value?): String = try {
    if (v is V8ValueObject) (v.getString("stack") ?: v.toString()) else v?.toString() ?: "?"
  } catch (_: Throwable) {
    v.toString()
  }

  /** Calls the global JS function `name` (JS thread). */
  private fun call(name: String, vararg args: Any?) {
    if (stopped) return
    try {
      val cached = cachedFns[name]
      if (cached != null) {
        cached.callVoid(null, *args)
      } else if (global.has(name)) {
        // A bundle that threw before it defined its handlers (an OTA being rolled back) gets nothing.
        global.invokeVoid(name, *args)
      }
    } catch (e: Throwable) {
      AppLog.write("error", "$name failed: ${e.message}")
    } finally {
      for (a in args) if (a is V8Value) try { a.close() } catch (_: Throwable) {}
    }
  }

  /** A Uint8Array copy of `data` in the runtime (JS thread). */
  fun u8(data: ByteArray): V8ValueTypedArray {
    val arr = v8.createV8ValueTypedArray(V8ValueType.Uint8Array, data.size)
    if (data.isNotEmpty()) arr.fromBytes(data)
    return arr
  }

  private fun longOf(v: V8Value?): Long = when (v) {
    is V8ValueInteger -> v.value.toLong()
    is V8ValueLong -> v.value
    is V8ValueDouble -> v.value.toLong()
    else -> 0L
  }

  /** A request body streamed from a file, reporting upload progress at most once per percent. */
  private inner class FileBody(private val file: File, private val type: MediaType?, private val id: Int) : RequestBody() {
    override fun contentType() = type
    override fun contentLength() = file.length()
    override fun writeTo(sink: BufferedSink) {
      val total = file.length()
      var sent = 0L
      var percent = -1L
      file.source().use { src ->
        val buf = okio.Buffer()
        while (true) {
          val n = src.read(buf, 256 * 1024)
          if (n < 0) break
          sink.write(buf, n)
          sent += n
          val now = if (total > 0) sent * 100 / total else 100
          if (now != percent) {
            percent = now
            val at = sent.toDouble()
            perform { call("__fetchEvent", id, "sent", at, total.toDouble()) }
          }
        }
      }
    }
  }

  private fun bytesOf(v: V8Value?): ByteArray? = when (v) {
    is V8ValueString -> v.value.toByteArray(Charsets.UTF_8)
    is V8ValueTypedArray -> withView(v) { bb, off, len -> copyOut(bb, off, len) }
    is V8ValueArrayBuffer -> {
      val bb = v.byteBuffer
      copyOut(bb, 0, bb.capacity())
    }
    else -> null
  }

  /**
   * `len` bytes of `bb` from `off`, in one bulk copy. The absolute `get(index, dst, …)` is API 35,
   * so this reads through a duplicate (a view sharing V8's memory, its own position) whose position
   * it moves, leaving `bb` itself as it was for anyone else holding it.
   */
  private fun copyOut(bb: java.nio.ByteBuffer, off: Int, len: Int): ByteArray {
    val out = ByteArray(len)
    if (len > 0) {
      val view = bb.duplicate()
      view.position(off)
      view.get(out, 0, len)
    }
    return out
  }

  /**
   * A typed array's bytes, honouring its view: Javet's `toBytes()` copies from the start of the
   * backing buffer, which is wrong for a `subarray`. `bb` is a direct buffer over V8's memory,
   * valid only inside `f`.
   */
  private fun <T> withView(v: V8ValueTypedArray, f: (java.nio.ByteBuffer, Int, Int) -> T): T {
    val off = v.byteOffset
    val len = v.byteLength
    return v.buffer.use { buf -> f(buf.byteBuffer, off, len) }
  }

  /** Engine → TS: a JSON line from the engine, decoded and delivered on the JS thread (keeps UTF-8 decode off the render thread). */
  fun deliver(line: ByteArray) {
    perform { call("__runeEvent", String(line, Charsets.UTF_8)) }
  }

  fun deliver(line: String) {
    perform { call("__runeEvent", line) }
  }

  private fun install(env: Map<String, Any?>) {
    val n = v8.createV8ValueObject()
    n.set("env", env)
    n.bind(Natives())
    global.set("__native", n)
  }

  companion object {
    /** The app's own storage (localStorage, the UI state, the server registry). */
    const val STORAGE_PREFS = "stella-rune-storage"
    /** Whether V8's library (and the ICU data it reads as it loads) is in, which happens once per process. */
    @Volatile private var v8Loaded = false
    private const val STOP_WAIT_MS = 1000L
    private val HOT_FNS = arrayOf("__runeEvent", "__timerFire", "__fetchEvent", "__wsEvent", "__rafFire")

    /** Replaces `path` atomically (temp + rename) so a write cut short never leaves half a file. */
    private fun writeAtomic(path: String, data: ByteArray): Boolean = try {
      val dest = File(path)
      val parent = dest.parentFile
      parent?.mkdirs()
      val tmp = File(parent ?: dest.absoluteFile.parentFile, ".${dest.name}.tmp")
      tmp.writeBytes(data)
      if (!tmp.renameTo(dest)) {
        dest.writeBytes(data)
        tmp.delete()
      }
      true
    } catch (_: IOException) {
      false
    }
  }

  /** `__native`'s functions (JS thread). */
  inner class Natives {
    @V8Function(name = "push")
    fun push(v: V8Value?) {
      if (stopped) return
      if (v is V8ValueTypedArray) {
        withView(v) { bb, off, len ->
          if (bb.isDirect) Engine.nativePushDirect(bb, off, len) else bytesOf(v)?.let { Engine.nativePush(it, it.size) }
        }
        return
      }
      val data = bytesOf(v) ?: return
      Engine.nativePush(data, data.size)
    }

    @V8Function(name = "viewsDeliver")
    fun viewsDeliver(json: String) {
      if (stopped) return
      Engine.nativeViewsDeliver(json.toByteArray(Charsets.UTF_8))
    }

    @V8Function(name = "requestFrame")
    fun requestFrame() {
      if (stopped) return
      mainHandler.post { RuneView.wantAnimationFrame() }
    }

    @V8Function(name = "log")
    fun log(level: String, msg: String) = AppLog.write(level, msg)

    @V8Function(name = "now")
    fun now(): Double = System.nanoTime() / 1e6

    @V8Function(name = "epochNow")
    fun epochNow(): Double = System.currentTimeMillis().toDouble()

    @V8Function(name = "setTimer")
    fun setTimer(id: Int, ms: Double, repeats: Boolean) {
      timers.remove(id)?.let { handler.removeCallbacks(it) }
      oneShotDue.remove(id)
      val delay = maxOf(0L, ms.toLong())
      val r = object : Runnable {
        override fun run() {
          if (stopped || timers[id] !== this) return
          if (repeats) handler.postDelayed(this, maxOf(1L, delay)) else { timers.remove(id); oneShotDue.remove(id) }
          call("__timerFire", id)
        }
      }
      timers[id] = r
      if (!repeats) {
        val due = SystemClock.uptimeMillis() + delay
        oneShotDue[id] = due
        if (due < earliestOneShotDue) earliestOneShotDue = due
      }
      handler.postDelayed(r, delay)
    }

    @V8Function(name = "clearTimer")
    fun clearTimer(id: Int) {
      timers.remove(id)?.let { handler.removeCallbacks(it) }
      oneShotDue.remove(id)
    }

    @V8Function(name = "post")
    fun post(json: String) {
      val m = try { JSONObject(json) } catch (_: Throwable) { return }
      mainHandler.post { if (!stopped) onAppCommand?.invoke(m) }
    }

    // Storage (localStorage and the UI state): synchronous, like the web's.
    @V8Function(name = "storageGet")
    fun storageGet(k: String): String? = storage.getString(k, null)

    @V8Function(name = "storageSet")
    fun storageSet(k: String, v: String) = storage.edit().putString(k, v).apply()

    @V8Function(name = "storageRemove")
    fun storageRemove(k: String) = storage.edit().remove(k).apply()

    @V8Function(name = "storageKeys")
    fun storageKeys(): List<String> = storage.all.filterValues { it is String }.keys.toList()

    // Secrets (the account session, saved-login keys): KeyStore-encrypted, this phone only.
    @V8Function(name = "secureGet")
    fun secureGet(k: String): String? = SecureValues.get(k)

    @V8Function(name = "secureSet")
    fun secureSet(k: String, v: String): Boolean = SecureValues.set(k, v)

    @V8Function(name = "secureRemove")
    fun secureRemove(k: String) = SecureValues.remove(k)

    @V8Function(name = "random")
    fun random(count: Int): V8Value {
      val b = ByteArray(maxOf(0, count))
      random.nextBytes(b)
      return u8(b)
    }

    @V8Function(name = "digest")
    fun digest(alg: String, v: V8Value?): V8Value {
      val d = bytesOf(v) ?: ByteArray(0)
      val name = when (alg.uppercase()) {
        "SHA-1" -> "SHA-1"
        "SHA-384" -> "SHA-384"
        "SHA-512" -> "SHA-512"
        else -> "SHA-256"
      }
      return u8(MessageDigest.getInstance(name).digest(d))
    }

    @V8Function(name = "hmac")
    fun hmac(alg: String, key: V8Value?, v: V8Value?): V8Value {
      val name = if (alg.uppercase() == "SHA-512") "HmacSHA512" else "HmacSHA256"
      val k = bytesOf(key) ?: ByteArray(0)
      val mac = Mac.getInstance(name)
      mac.init(SecretKeySpec(if (k.isEmpty()) ByteArray(1) else k, name))
      return u8(mac.doFinal(bytesOf(v) ?: ByteArray(0)))
    }

    @V8Function(name = "readFile")
    fun readFile(path: String): V8Value? {
      val f = File(path)
      if (!f.isFile) return v8.createV8ValueNull()
      return try { u8(f.readBytes()) } catch (_: IOException) { v8.createV8ValueNull() }
    }

    @V8Function(name = "readFileRange")
    fun readFileRange(path: String, offset: V8Value?, length: V8Value?): V8Value? = try {
      RandomAccessFile(path, "r").use { f ->
        val at = longOf(offset).coerceIn(0L, f.length())
        val buf = ByteArray(longOf(length).coerceIn(0L, f.length() - at).toInt())
        f.seek(at)
        f.readFully(buf)
        u8(buf)
      }
    } catch (_: IOException) {
      v8.createV8ValueNull()
    }

    @V8Function(name = "appendFile")
    fun appendFile(path: String, v: V8Value?): Boolean {
      val d = bytesOf(v) ?: return false
      return try {
        fileIo.submit<Boolean> {
          try {
            val f = File(path)
            f.parentFile?.mkdirs()
            FileOutputStream(f, true).use { it.write(d) }
            true
          } catch (_: IOException) {
            false
          }
        }.get()
      } catch (_: Throwable) {
        false
      }
    }

    @V8Function(name = "moveFile")
    fun moveFile(from: String, to: String): Boolean = try {
      fileIo.submit<Boolean> {
        val dest = File(to)
        dest.delete()
        File(from).renameTo(dest)
      }.get()
    } catch (_: Throwable) {
      false
    }

    @V8Function(name = "readText")
    fun readText(path: String): String? = try { File(path).takeIf { it.isFile }?.let { String(it.readBytes(), Charsets.UTF_8) } } catch (_: IOException) { null }

    // File mutations share `fileIo` in FIFO call order: `writeFile` waits for its own, while
    // `writeFileLater` returns immediately so conversation-cache and thumbnail-index rewrites never
    // stall the V8 thread (matching ios/StellaRune/JSRuntime.swift).
    @V8Function(name = "writeFile")
    fun writeFile(path: String, v: V8Value?): Boolean {
      val d = bytesOf(v) ?: return false
      return try {
        fileIo.submit<Boolean> { writeAtomic(path, d) }.get()
      } catch (_: Throwable) {
        false
      }
    }

    @V8Function(name = "writeFileLater")
    fun writeFileLater(path: String, v: V8Value?) {
      val d = bytesOf(v) ?: return
      try {
        fileIo.execute { writeAtomic(path, d) }
      } catch (_: Throwable) {}
    }

    @V8Function(name = "removeFile")
    fun removeFile(path: String): Boolean = try {
      fileIo.submit<Boolean> { File(path).delete() }.get()
    } catch (_: Throwable) {
      false
    }

    @V8Function(name = "listFiles")
    fun listFiles(path: String): List<String> = File(path).list()?.sorted() ?: emptyList()

    @V8Function(name = "fileSize")
    fun fileSize(path: String): Double = File(path).let { if (it.exists()) it.length().toDouble() else -1.0 }

    @V8Function(name = "fetch")
    fun fetch(id: Int, req: V8ValueObject, body: V8Value?) {
      val url = req.getString("url")
      val method = (req.getString("method") ?: "GET").uppercase()
      val manual = req.getString("redirect") == "manual"
      val include = req.getString("credentials") == "include"
      val headers = Headers.Builder()
      try {
        req.get<V8ValueObject>("headers")?.use { h ->
          h.forEach<V8Value, V8Value, Exception> { k, v -> headers.add(k.toString(), v.toString()) }
        }
      } catch (_: Throwable) {}
      val built = headers.build()
      val bodyFile = req.getString("bodyFile")?.let(::File)
      val data = if (bodyFile == null) bytesOf(body) else null
      val rb = when {
        bodyFile != null -> FileBody(bodyFile, built["content-type"]?.toMediaTypeOrNull(), id)
        data != null -> data.toRequestBody(built["content-type"]?.toMediaTypeOrNull())
        method == "POST" || method == "PUT" || method == "PATCH" -> ByteArray(0).toRequestBody(null)
        else -> null
      }
      val request = try {
        Request.Builder().url(url ?: "").headers(built).method(method, rb).build()
      } catch (e: Throwable) {
        call("__fetchEvent", id, "error", "bad request: ${e.message}")
        return
      }
      val client = when {
        include && manual -> httpCookiesManual
        include -> httpCookies
        manual -> httpManual
        else -> http
      }
      val c = client.newCall(request)
      calls[id] = c
      c.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
          calls.remove(id)
          perform { call("__fetchEvent", id, "error", e.message ?: "network error") }
        }

        override fun onResponse(call: Call, response: Response) {
          val hs = HashMap<String, String>()
          for (name in response.headers.names()) hs[name.lowercase()] = response.headers.values(name).joinToString(", ")
          val status = response.code
          val finalUrl = response.request.url.toString()
          perform { call("__fetchEvent", id, "head", status, hs, finalUrl) }
          try {
            response.body.source().use { src ->
              val buf = okio.Buffer()
              while (true) {
                val read = src.read(buf, 64 * 1024)
                if (read < 0) break
                val chunk = buf.readByteArray()
                perform { call("__fetchEvent", id, "data", u8(chunk)) }
              }
            }
            perform { call("__fetchEvent", id, "end") }
          } catch (e: IOException) {
            perform { call("__fetchEvent", id, "error", e.message ?: "network error") }
          } finally {
            calls.remove(id)
            response.close()
          }
        }
      })
    }

    @V8Function(name = "fetchAbort")
    fun fetchAbort(id: Int) {
      calls.remove(id)?.cancel()
    }

    @V8Function(name = "wsOpen")
    fun wsOpen(id: Int, url: String, list: V8Value?) {
      val protocols = ArrayList<String>()
      if (list is com.caoccao.javet.values.reference.V8ValueArray) {
        for (i in 0 until list.length) protocols.add(list.getString(i))
      }
      val b = try { Request.Builder().url(url) } catch (_: Throwable) {
        call("__wsEvent", id, "error", "bad url")
        return
      }
      if (protocols.isNotEmpty()) b.header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
      val ws = httpCookies.newWebSocket(b.build(), object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          val proto = response.header("Sec-WebSocket-Protocol") ?: ""
          perform { call("__wsEvent", id, "open", proto) }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          perform { call("__wsEvent", id, "message", text) }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          val b = bytes.toByteArray()
          perform { call("__wsEvent", id, "message", u8(b)) }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(code, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(id)
          perform { call("__wsEvent", id, "close", code, reason) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          sockets.remove(id)
          perform { call("__wsEvent", id, "error", t.message ?: "socket error") }
        }
      })
      sockets[id] = ws
    }

    @V8Function(name = "wsSend")
    fun wsSend(id: Int, v: V8Value?) {
      val ws = sockets[id] ?: return
      if (v is V8ValueString) ws.send(v.value) else ws.send((bytesOf(v) ?: ByteArray(0)).toByteString())
    }

    @V8Function(name = "wsClose")
    fun wsClose(id: Int, code: Int, reason: String) {
      sockets.remove(id)?.close(if (code in 1000..4999) code else 1000, reason)
    }
  }
}

/**
 * The cookies `credentials: "include"` requests send and keep, as HTTPCookieStorage.shared does on
 * iOS: in memory, with the persistent ones kept across launches in the app's preferences.
 */
class StoredCookies private constructor(context: Context) : CookieJar {
  private val prefs = context.getSharedPreferences("stella-rune-cookies", Context.MODE_PRIVATE)
  private val cookies = ArrayList<Cookie>()

  init {
    for (line in prefs.getStringSet(KEY, emptySet()).orEmpty()) {
      val tab = line.indexOf('\t')
      if (tab <= 0) continue
      val url = line.substring(0, tab).toHttpUrlOrNull() ?: continue
      Cookie.parse(url, line.substring(tab + 1))?.let { cookies.add(it) }
    }
  }

  @Synchronized
  override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
    val now = System.currentTimeMillis()
    for (c in cookies) {
      this.cookies.removeAll { it.name == c.name && it.domain == c.domain && it.path == c.path }
      if (c.expiresAt > now) this.cookies.add(c)
    }
    persist(now)
  }

  @Synchronized
  override fun loadForRequest(url: HttpUrl): List<Cookie> {
    val now = System.currentTimeMillis()
    if (cookies.removeAll { it.expiresAt <= now }) persist(now)
    return cookies.filter { it.matches(url) }
  }

  private fun persist(now: Long) {
    val kept = cookies.filter { it.persistent && it.expiresAt > now }.map { "https://${it.domain}${it.path}\t$it" }.toSet()
    prefs.edit().putStringSet(KEY, kept).apply()
  }

  companion object {
    private const val KEY = "cookies"
    @Volatile private var instance: StoredCookies? = null

    /** One jar for the process, so a reload's runtime keeps the session cookies the old one had. */
    fun shared(context: Context): StoredCookies = instance ?: synchronized(this) {
      instance ?: StoredCookies(context.applicationContext).also { instance = it }
    }
  }
}

/** The app's log: logcat (`adb logcat -s stella`) plus files/stella-rune.log. */
object AppLog {
  private var file: File? = null
  private val lock = Any()

  fun open(context: Context) {
    file = File(context.filesDir, "stella-rune.log").also { it.writeText("") }
  }

  fun write(level: String, msg: String) {
    val prio = when (level) {
      "error" -> Log.ERROR
      "warn" -> Log.WARN
      "debug" -> Log.DEBUG
      else -> Log.INFO
    }
    Log.println(prio, "stella", msg)
    val t = String.format("%.3f", System.nanoTime() / 1e9)
    synchronized(lock) {
      try { file?.appendText("[$t] $level: $msg\n") } catch (_: IOException) {}
    }
  }
}
