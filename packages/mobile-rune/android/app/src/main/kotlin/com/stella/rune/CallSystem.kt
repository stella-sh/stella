package com.stella.rune

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.telecom.DisconnectCause
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.util.concurrent.FutureTask

internal class PhoneCall(val ctx: Context, val id: String, val conversation: String, val title: String, val until: Long) {
  var connection: SystemConnection? = null
  var answered = false
  var audio: CallAudio? = null
  var ringtone: Ringtone? = null
  var vibrator: Vibrator? = null
  var notified = false
  var quiet = false
  var service = false
  var activity: CallActivity? = null
}

/** The OS and JS refer to the same callId. The device id belongs to one signed-in
 * owner. A cold launch waits for that same owner to register before releasing actions.
 * A cancel delivered out of order can suppress a late ring, never an accepted call. */
internal object CallSystem {
  private val main = Handler(Looper.getMainLooper())
  private var registered: String? = null
  var call: PhoneCall? = null
    private set
  val answered get() = call?.answered == true
  private fun prefs(ctx: Context) = ctx.getSharedPreferences("stella-calls", Context.MODE_PRIVATE)
  private fun words(ctx: Context) = JSONObject(prefs(ctx).getString("words", "{}")!!)
  fun word(ctx: Context, key: String, fallback: String) = words(ctx).optString(key).ifEmpty { fallback }

  fun register(m: JSONObject) {
    val ctx = App.appContext
    val p = prefs(ctx)
    val owner = if (m.isNull("owner")) null else m.optString("owner").ifBlank { null }
    val device = m.optString("deviceId")
    if (owner == null || owner != p.getString("owner", null) || device != p.getString("device", null)) {
      call?.let { Rtc.end(it.id) }
      CallNotice.cancel(ctx)
      p.edit().clear().apply()
    }
    registered = owner
    if (owner == null || device.isBlank()) return
    p.edit().putString("owner", owner).putString("device", device)
      .putString("words", m.optJSONObject("words")?.toString() ?: "{}").apply()
    replay(ctx)
    // For a developer's own, explicitly approved Preview device, produce only the
    // enrollment pin. Keep STELLA_PUSH=0 while preparing the allowlist.
    val pin = BuildConfig.STELLA_DEV && App.devEnv["STELLA_CALL_PIN"] == "1"
    val enabled = App.devEnv["STELLA_PUSH"] != "0"
    if ((pin || enabled) && FirebaseApp.getApps(ctx).isNotEmpty()) {
      FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
        if (registered == owner && p.getString("device", null) == device) {
          if (pin) {
            // FCM tokens are opaque. Use a JSON string, not shell escaping, and
            // match JSON.stringify's unescaped forward slashes byte for byte.
            val encoded = JSONObject.quote(token).replace("\\/", "/")
            val bytes = "[$encoded,\"\"]".toByteArray(Charsets.UTF_8)
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            runCatching { java.io.File(ctx.cacheDir, "call-device.sha256").writeText(digest.joinToString("") { "%02x".format(it) }) }
          }
          if (enabled) emitToken(ctx, token)
        }
      }
    }
  }

  private fun emitToken(ctx: Context, token: String) {
    val owner = registered ?: return
    if (App.devEnv["STELLA_PUSH"] != "0" && token.isNotBlank()) Rtc.event("token").put("token", token).put("development", false)
      .put("appId", ctx.packageName).put("owner", owner).send()
  }
  fun refreshToken(ctx: Context, token: String) { main.post { emitToken(ctx, token) } }

  /** Firebase callbacks run on a worker, while Telecom, notification actions and
   * lifecycle callbacks use main. Finish posting the notification before returning. */
  fun receive(ctx: Context, data: Map<String, String>): Boolean {
    val kind = data["kind"]
    if (kind != "social-ring" && kind != "social-ring-end") return false
    val receive = FutureTask {
      val device = data["deviceId"]
      val id = data["callId"]
      val until = data["until"]?.toLongOrNull() ?: 0L
      val p = prefs(ctx)
      if (!device.isNullOrEmpty() && p.getString("device", null) == device && !id.isNullOrEmpty()) {
        if (kind == "social-ring-end") {
          remember(ctx, id, until)
          if (call?.id == id && !answered) finish(id)
          else if (call == null && p.getString("ring", null) == id) {
            p.edit().remove("ring").apply()
            CallNotice.cancel(ctx)
          }
        } else {
          incoming(PhoneCall(ctx, id, data["conversationId"].orEmpty(), data["title"].orEmpty(), until))
        }
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) receive.run() else main.post(receive)
    receive.get()
    return true
  }

  private fun remember(ctx: Context, id: String, until: Long) {
    val p = prefs(ctx)
    val now = System.currentTimeMillis()
    val closed = JSONObject(p.getString("closed", "{}")!!)
    for (key in closed.keys().asSequence().toList()) if (closed.optLong(key) <= now) closed.remove(key)
    closed.put(id, maxOf(until, now + 60_000))
    p.edit().putString("closed", closed.toString()).apply()
  }

  fun ring(m: JSONObject) {
    if (m.isNull("callId")) {
      call?.takeUnless { it.answered }?.let { item ->
        if (item.id == m.optString("answering")) begin(item) else finish(item.id)
      }
    } else if (registered != null) incoming(fromJs(m))
  }
  private fun fromJs(m: JSONObject) = PhoneCall(App.appContext, m.optString("callId"),
    m.optString("conversationId"), m.optString("title"), m.optLong("until"))

  private fun incoming(item: PhoneCall) {
    val now = System.currentTimeMillis()
    if (item.until <= now || item.until > now + 120_000 || item.conversation.isBlank() || answered) return
    val p = prefs(item.ctx)
    if (JSONObject(p.getString("closed", "{}")!!).optLong(item.id) > now || item.id == call?.id) return
    call?.let { finish(it.id) }
    call = item
    p.edit().putString("ring", item.id).putString("conversation", item.conversation)
      .putString("title", item.title).putLong("until", item.until).apply()
    CallConnections.start(item.ctx, item, incoming = true)
    main.postDelayed({ if (item === call && !item.answered) finish(item.id) }, item.until - now)
    visible(App.onScreen)
  }

  /** Recover a still-live ring after Android reclaimed the process with the
   * notification still up. Never create a call from data in a launch intent. */
  fun lookup(ctx: Context, id: String?): PhoneCall? {
    if (id.isNullOrEmpty()) return null
    val p = prefs(ctx)
    if (call == null && p.getString("ring", null) == id) {
      incoming(PhoneCall(ctx.applicationContext, id, p.getString("conversation", "")!!,
        p.getString("title", "")!!, p.getLong("until", 0)))
    }
    return call?.takeIf { it.id == id }
  }

  @Suppress("DEPRECATION")
  fun visible(on: Boolean) {
    val item = call ?: return
    if (item.answered || item.quiet) return
    val ctx = item.ctx
    if (!on && !item.notified) {
      stopSound(item)
      item.notified = CallNotice.incoming(item)
    } else if (on) {
      if (item.notified) CallNotice.cancel(ctx)
      item.notified = false
      item.activity?.finish()
      val nm = ctx.getSystemService(NotificationManager::class.java)
      val am = ctx.getSystemService(AudioManager::class.java)
      if (nm.currentInterruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL ||
        am.ringerMode == AudioManager.RINGER_MODE_SILENT || item.ringtone != null || item.vibrator != null) return
      val channel = nm.getNotificationChannel(CallNotice.INCOMING)
      if (channel != null && channel.importance < NotificationManager.IMPORTANCE_DEFAULT) return
      val attrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build()
      if (am.ringerMode == AudioManager.RINGER_MODE_NORMAL) {
        val uri = if (channel == null) RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE) else channel.sound
        if (uri != null) item.ringtone = RingtoneManager.getRingtone(ctx, uri)?.apply {
          audioAttributes = attrs
          isLooping = true
          play()
        }
      }
      if (channel == null || channel.shouldVibrate()) {
        item.vibrator = ctx.getSystemService(Vibrator::class.java)?.apply {
          vibrate(VibrationEffect.createWaveform(longArrayOf(0, 500, 220, 500, 1800), 0), attrs)
        }
      }
    }
  }
  private fun stopSound(item: PhoneCall) {
    item.vibrator?.cancel()
    item.vibrator = null
    item.ringtone?.stop()
    item.ringtone = null
  }
  fun silence(item: PhoneCall) {
    if (item !== call) return
    item.quiet = true
    stopSound(item)
    if (item.notified) CallNotice.cancel(item.ctx)
    item.notified = false
  }

  /** An accepted incoming call keeps its Telecom connection while JS joins the
   * SFU. A matching rtc.open on reconnect swaps only the peer, not that call. */
  private fun begin(item: PhoneCall) {
    if (item.answered) return
    item.answered = true
    silence(item)
    prefs(item.ctx).edit().remove("ring").remove("title").remove("conversation").apply()
    item.connection?.setActive()
    item.activity?.render()
  }
  fun answer(item: PhoneCall) {
    if (item !== call || item.answered) return
    if (item.until <= System.currentTimeMillis()) return finish(item.id)
    begin(item)
    if (Mic.granted(item.ctx)) startService(item)
    action(item, "answer")
    main.postDelayed({ if (call === item && item.audio == null) Rtc.end(item.id) }, 60_000)
  }
  fun show(item: PhoneCall) { action(item, "show") }
  fun dismiss(item: PhoneCall) {
    if (item !== call) return
    val kind = if (item.answered) "end" else "decline"
    Rtc.end(item.id)
    action(item, kind)
  }

  private fun action(item: PhoneCall, kind: String) {
    val ctx = item.ctx
    val payload = Rtc.event(kind).put("callId", item.id).put("conversationId", item.conversation)
    prefs(ctx).edit().putString("action", payload.toString()).putLong("at", System.currentTimeMillis()).commit()
    App.boot(ctx, null)
    replay(ctx)
  }
  private fun replay(ctx: Context) {
    val p = prefs(ctx)
    if (registered == null || registered != p.getString("owner", null)) return
    val action = p.getString("action", null)?.let(::JSONObject) ?: return
    p.edit().remove("action").apply()
    if (System.currentTimeMillis() - p.getLong("at", 0) > 60_000) return
    if (action.optString("kind") == "answer" && call?.id != action.optString("callId")) return
    action.send()
  }

  fun accept(m: JSONObject) {
    val id = m.optString("callId")
    call?.takeUnless { it.id == id }?.let { finish(it.id) }
    val item = call ?: fromJs(m).also {
      call = it
      CallConnections.start(it.ctx, it, incoming = m.optBoolean("answering"))
    }
    begin(item)
  }
  fun connected(peer: String) {
    val item = call ?: return
    startService(item)
    val audio = item.audio ?: CallAudio(item).also { item.audio = it }
    audio.peer(peer)
  }
  private fun startService(item: PhoneCall) {
    if (item.service) return
    try {
      item.ctx.startForegroundService(Intent(item.ctx, CallService::class.java))
      item.service = true
    } catch (_: RuntimeException) {
      if (BuildConfig.STELLA_DEV) android.util.Log.w("StellaRTC", "Foreground service unavailable")
    }
  }
  fun route(value: String) { call?.audio?.select(value) }
  fun finish(id: String) {
    val item = call?.takeIf { it.id == id } ?: return
    silence(item)
    call = null
    remember(item.ctx, id, item.until)
    prefs(item.ctx).edit().remove("ring").remove("title").remove("conversation").apply()
    item.activity?.finish()
    item.audio?.close()
    item.audio = null
    item.connection?.setDisconnected(DisconnectCause(if (item.answered) DisconnectCause.LOCAL else DisconnectCause.REJECTED))
    item.connection?.destroy()
    item.connection = null
    if (item.service) item.ctx.stopService(Intent(item.ctx, CallService::class.java))
  }
  fun reset() {
    registered = null
    call?.let { finish(it.id) }
  }
}