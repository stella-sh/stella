package com.stella.rune

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Push notifications, as ios/StellaRune/Push.swift: permission (POST_NOTIFICATIONS on Android
 * 13+), the FCM token (TS turns it into the Expo push token the backend sends through, as
 * expo-notifications does), the channels, and the notifications FCM delivers, drawn here from
 * Expo's data message with the categories' action buttons.
 *
 * Every response to a notification (a tap or an action button) goes into a journal on disk before
 * anything else, with the account it belongs to, and leaves it only when TS acknowledges it
 * (`push.ack`) after the action succeeded; TS reads what is left (`push.pending`) on start, on
 * sign-in and on reconnecting. An action button wakes the JS without opening the app.
 */
object Push {
  const val ACTION_OPEN = "com.stella.rune.push.OPEN"
  const val ACTION_ACT = "com.stella.rune.push.ACT"
  const val EXTRA_NOTIFICATION = "notification"
  const val EXTRA_ACTION = "action"
  /** The non-exported alias of MainActivity that notification taps open (AndroidManifest.xml). */
  const val OPEN_ALIAS = "com.stella.rune.PushOpen"
  const val RETRY_CATEGORY = "push_retry"
  const val RETRY_ACTION = "retry"
  private const val PREFS = "stella-push"
  private const val JOURNAL_MAX = 32
  private const val ACTION_TTL_MS = 7L * 24 * 3600 * 1000
  private const val TAP_TTL_MS = 15L * 60 * 1000
  private const val EXPO_TOKEN_URL = "https://exp.host/--/api/v2/push/getExpoPushToken"

  private val main = Handler(Looper.getMainLooper())
  private var permission: ActivityResultLauncher<String>? = null
  private val permissionWaiters = mutableListOf<(Boolean) -> Unit>()
  private val ackWaiters = HashMap<String, MutableList<() -> Unit>>()

  private fun prefs(ctx: Context): SharedPreferences = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  /** From MainActivity.onCreate: the permission request has to be registered before the activity starts. */
  fun registerActivity(a: ComponentActivity) {
    permission = a.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val waiters = permissionWaiters.toList()
      permissionWaiters.clear()
      for (w in waiters) w(granted)
    }
  }

  fun handle(m: JSONObject): Boolean {
    val ctx = App.appContext
    when (m.optString("cmd")) {
      "push.status" -> reply(m, JSONObject().put("status", status(ctx)))
      "push.register" -> register(ctx, m)
      "push.openSettings" -> {
        val a = App.activity
        if (a == null) {
          fail(m, "Stella isn't on screen.", "unavailable")
          return true
        }
        try {
          a.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName))
          reply(m, null)
        } catch (e: android.content.ActivityNotFoundException) {
          fail(m, "Notification settings aren't available.", "unavailable")
        }
      }
      "push.categories" -> {
        val e = prefs(ctx).edit().putString("categories", (m.optJSONArray("categories") ?: JSONArray()).toString())
        m.optJSONObject("words")?.let { e.putString("words", it.toString()) }
        e.apply()
        ensureChannels(ctx)
        watchNetwork(ctx)
        reply(m, null)
      }
      "push.pending" -> reply(m, JSONArray(journal(ctx).map { it }))
      "push.ack" -> {
        ack(ctx, m.optString("key"))
        reply(m, null)
      }
      "push.notify" -> {
        val n = m.optJSONObject("notification") ?: JSONObject()
        if (n.optString("id").isNotEmpty()) show(ctx, n, n.optString("channel").ifEmpty { "default" }, emptyMap())
        reply(m, null)
      }
      "push.unnotify" -> {
        NotificationManagerCompat.from(ctx).cancel(m.optString("id"), 0)
        reply(m, null)
      }
      // A Messages conversation's notification is tagged with its thread.
      "push.forgetThread" -> {
        NotificationManagerCompat.from(ctx).cancel(m.optString("thread"), 0)
        reply(m, null)
      }
      "push.clear" -> {
        synchronized(this) {
          prefs(ctx).edit().remove("owner").remove("expo").apply()
          // Prune old-account Messages taps; reminder actions can wait for their owner.
          journal(ctx)
          NotificationManagerCompat.from(ctx).cancelAll()
        }
        reply(m, null)
      }
      else -> return false
    }
    return true
  }

  private var watching = false

  /** The network coming back: TS applies what the journal holds. */
  private fun watchNetwork(ctx: Context) {
    if (watching) return
    watching = true
    ctx.getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        App.js?.deliver(JSONObject().put("t", "phone.push").put("kind", "online").toString())
      }
    })
  }

  // MARK: registration

  private fun granted(ctx: Context): Boolean =
    (Build.VERSION.SDK_INT < 33 || ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
      NotificationManagerCompat.from(ctx).areNotificationsEnabled()

  private fun status(ctx: Context): String = when {
    granted(ctx) -> "granted"
    Build.VERSION.SDK_INT >= 33 && !prefs(ctx).getBoolean("asked", false) -> "undetermined"
    else -> "denied"
  }

  /** Firebase starts from the string resources the build adds when it has a config for this app id (app/build.gradle.kts). */
  private fun firebase(ctx: Context): Boolean =
    FirebaseApp.getApps(ctx).isNotEmpty() || try { FirebaseApp.initializeApp(ctx) != null } catch (_: Throwable) { false }

  /** Asks for permission once (Android remembers a refusal), then for the FCM token. */
  private fun register(ctx: Context, m: JSONObject) {
    val p = prefs(ctx)
    val e = p.edit()
    m.optString("owner").ifEmpty { null }?.let { e.putString("owner", it) }
    m.optString("projectId").ifEmpty { null }?.let { e.putString("projectId", it) }
    e.apply()
    ensureChannels(ctx)
    if (!firebase(ctx)) return fail(m, "This build has no Firebase config for ${ctx.packageName}.", "unsupported")
    val proceed: (Boolean, Boolean) -> Unit = { ok, asked ->
      if (!ok) reply(m, JSONObject().put("status", if (asked) "denied" else status(ctx)))
      else token(ctx, m)
    }
    val launcher = permission
    if (granted(ctx)) return proceed(true, false)
    // Registering on every sign-in / auth refresh must not reopen a permission the person
    // declined. Join a prompt already on screen, but only launch one prompt per install.
    if (permissionWaiters.isNotEmpty()) {
      permissionWaiters.add { ok -> proceed(ok && granted(ctx), true) }
      return
    }
    val canAsk = !p.getBoolean("asked", false) && Build.VERSION.SDK_INT >= 33 && m.optBoolean("prompt", true) && launcher != null && App.activity != null &&
      ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    if (!canAsk) return proceed(false, false)
    permissionWaiters.add { ok -> proceed(ok && granted(ctx), true) }
    if (permissionWaiters.size == 1) {
      try {
        launcher!!.launch(Manifest.permission.POST_NOTIFICATIONS)
        p.edit().putBoolean("asked", true).apply()
      } catch (t: Throwable) {
        AppLog.write("warn", "push: permission request failed: ${t.message}")
        val waiters = permissionWaiters.toList()
        permissionWaiters.clear()
        for (w in waiters) w(false)
      }
    }
  }

  private fun token(ctx: Context, m: JSONObject) {
    val fcm = FirebaseMessaging.getInstance()
    // Play services draws notification messages itself for a delegating app in the background,
    // without the app's buttons or taps (StellaMessagingService). The manifest turns delegation off
    // for a new install; one that turned it on before keeps it on (the system's) until told.
    try {
      if (fcm.isNotificationDelegationEnabled) fcm.setNotificationDelegationEnabled(false)
    } catch (t: Throwable) {
      AppLog.write("warn", "push: notification delegation: ${t.message}")
    }
    fcm.token.addOnCompleteListener { t ->
      val token = if (t.isSuccessful) t.result else null
      if (token.isNullOrEmpty()) {
        AppLog.write("warn", "push: no FCM token: ${t.exception?.message}")
        return@addOnCompleteListener fail(m, t.exception?.message ?: "FCM gave no token.", "no-token")
      }
      prefs(ctx).edit().putString("token", token).putBoolean("expo", true).apply()
      reply(m, JSONObject()
        .put("status", "granted")
        .put("type", "fcm")
        .put("deviceToken", token)
        .put("development", false)
        .put("appId", ctx.packageName)
        .put("installationId", installationId(ctx)))
    }
  }

  /** One id per install, as expo-notifications' `deviceId` (Expo keys its token by it). */
  fun installationId(ctx: Context): String {
    val p = prefs(ctx)
    p.getString("installationId", null)?.let { return it }
    val id = UUID.randomUUID().toString().lowercase()
    p.edit().putString("installationId", id).apply()
    return id
  }

  /**
   * FCM replaced the token. The Expo push token the backend holds is keyed by this install's id,
   * so telling Expo the new FCM token (as expo-notifications does) keeps it delivering even when
   * the JS isn't running; TS re-registers too when it is.
   */
  fun newToken(ctx: Context, token: String) {
    val p = prefs(ctx)
    val previous = p.getString("token", null)
    p.edit().putString("token", token).apply()
    if (previous == token) return
    App.js?.deliver(JSONObject().put("t", "phone.push").put("kind", "token").toString())
    val projectId = p.getString("projectId", null)
    if (!p.getBoolean("expo", false) || projectId.isNullOrEmpty()) return
    val body = JSONObject()
      .put("type", "fcm")
      .put("deviceId", installationId(ctx))
      .put("development", false)
      .put("appId", ctx.packageName)
      .put("deviceToken", token)
      .put("projectId", projectId)
    try {
      val client = OkHttpClient.Builder().callTimeout(20, TimeUnit.SECONDS).build()
      val request = Request.Builder().url(EXPO_TOKEN_URL).post(body.toString().toRequestBody("application/json".toMediaType())).build()
      client.newCall(request).execute().use { r -> AppLog.write(if (r.isSuccessful) "info" else "warn", "push: new FCM token sent to Expo (${r.code})") }
    } catch (t: Throwable) {
      AppLog.write("warn", "push: new FCM token not sent to Expo: ${t.message}")
    }
  }

  // MARK: channels and notifications

  private val channelDefaults = linkedMapOf(
    "default" to Pair("Notifications", NotificationManager.IMPORTANCE_DEFAULT),
    "reminders" to Pair("Reminders", NotificationManager.IMPORTANCE_HIGH),
    "user-ask" to Pair("Questions from Stella", NotificationManager.IMPORTANCE_HIGH),
    "user-ask-breakthrough" to Pair("Urgent questions from Stella", NotificationManager.IMPORTANCE_HIGH),
    "email" to Pair("Email", NotificationManager.IMPORTANCE_HIGH),
  )

  private fun words(ctx: Context): JSONObject? = prefs(ctx).getString("words", null)?.let { try { JSONObject(it) } catch (_: Throwable) { null } }

  /** The app's channels, named in the app's language (TS sends the words with the categories); creating one again only renames it. */
  private fun ensureChannels(ctx: Context) {
    val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
    val words = words(ctx)
    for ((id, d) in channelDefaults) {
      val name = words?.optString("channel.$id")?.ifEmpty { null } ?: d.first
      nm.createNotificationChannel(NotificationChannel(id, name, d.second))
    }
  }

  private fun categories(ctx: Context): Map<String, JSONArray> {
    val list = try { JSONArray(prefs(ctx).getString("categories", "[]")) } catch (_: Throwable) { JSONArray() }
    val out = HashMap<String, JSONArray>()
    for (i in 0 until list.length()) {
      val c = list.optJSONObject(i) ?: continue
      out[c.optString("id")] = c.optJSONArray("actions") ?: JSONArray()
    }
    return out
  }

  /** A notification FCM delivered: Expo's data message (`title`, `message`, `body` = the JSON `data`, `channelId`, `categoryId`, `tag`). */
  fun received(ctx: Context, msg: RemoteMessage) {
    val d = msg.data
    if (CallSystem.receive(ctx, d)) return
    val n = msg.notification
    val data = (d["body"] ?: d["data"])?.let { try { JSONObject(it) } catch (_: Throwable) { null } }
    // Read on some device (Stella Messages): that conversation's notification goes; nothing shows.
    if (data?.optString("kind") == "social-read") {
      NotificationManagerCompat.from(ctx).cancel(data.optString("thread").ifEmpty { "stella-messages:" + data.optString("conversationId") }, 0)
      return
    }
    val id = d["tag"]?.ifEmpty { null } ?: n?.tag ?: msg.messageId ?: UUID.randomUUID().toString()
    val notification = JSONObject()
      .put("id", id)
      .put("title", n?.title ?: d["title"] ?: "")
      .put("body", n?.body ?: d["message"] ?: "")
      .put("category", d["categoryId"] ?: "")
      .put("thread", "")
      .put("data", data ?: JSONObject.NULL)
    if (message(notification) && !prefs(ctx).contains("owner")) return
    App.js?.deliver(JSONObject().put("t", "phone.push").put("kind", "received").put("notification", notification).toString())
    // In front, the chat is already on screen: nothing shows, as on iOS.
    if (App.onScreen) return
    val channel = d["channelId"]?.ifEmpty { null } ?: n?.channelId ?: when (data?.optString("kind")) {
      "reminder" -> "reminders"
      "email-urgent" -> "email"
      else -> "default"
    }
    show(ctx, notification, channel, d)
  }

  @Synchronized
  fun show(ctx: Context, n: JSONObject, channel: String, extra: Map<String, String>) {
    if (message(n) && !prefs(ctx).contains("owner")) return
    val nm = NotificationManagerCompat.from(ctx)
    if (!granted(ctx)) return
    ensureChannels(ctx)
    val chan = if (nm.getNotificationChannel(channel) != null) channel else "default"
    val id = n.optString("id")
    val title = n.optString("title")
    val body = n.optString("body")
    val b = NotificationCompat.Builder(ctx, chan)
      .setSmallIcon(R.drawable.ic_stat_stella)
      .setContentTitle(title.ifEmpty { null })
      .setContentText(body.ifEmpty { null })
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(extra["autoDismiss"] != "false")
      .setOngoing(extra["sticky"] == "true")
      .setContentIntent(openIntent(ctx, n, "default"))
    if (chan == "reminders") b.setCategory(NotificationCompat.CATEGORY_REMINDER)
    val actions = categories(ctx)[n.optString("category")] ?: JSONArray()
    for (i in 0 until actions.length()) {
      val a = actions.optJSONObject(i) ?: continue
      val aid = a.optString("id").ifEmpty { continue }
      val intent = if (a.optBoolean("foreground")) openIntent(ctx, n, aid) else actIntent(ctx, n, aid)
      b.addAction(0, a.optString("title"), intent)
    }
    try {
      nm.notify(id, 0, b.build())
    } catch (e: SecurityException) {
      AppLog.write("warn", "push: can't post a notification: ${e.message}")
    }
  }

  private fun requestCode(n: JSONObject, action: String) = "${n.optString("id")}:$action".hashCode()

  private fun openIntent(ctx: Context, n: JSONObject, action: String): PendingIntent {
    val i = Intent(ACTION_OPEN)
      .setComponent(ComponentName(ctx, OPEN_ALIAS))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra(EXTRA_NOTIFICATION, n.toString())
      .putExtra(EXTRA_ACTION, action)
    if (message(n)) i.putExtra("messageOwner", prefs(ctx).getString("owner", null))
    return PendingIntent.getActivity(ctx, requestCode(n, action), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  private fun actIntent(ctx: Context, n: JSONObject, action: String): PendingIntent {
    val i = Intent(ACTION_ACT)
      .setComponent(ComponentName(ctx, PushActionReceiver::class.java))
      .putExtra(EXTRA_NOTIFICATION, n.toString())
      .putExtra(EXTRA_ACTION, action)
    if (message(n)) i.putExtra("messageOwner", prefs(ctx).getString("owner", null))
    return PendingIntent.getBroadcast(ctx, requestCode(n, action), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  private fun message(n: JSONObject?) = when (n?.optJSONObject("data")?.optString("kind")) {
    "social-message", "social-friend" -> true
    else -> false
  }
  // Bind pending taps to the account that displayed them. Android can deliver a
  // tap already in flight after sign-out/reload, even after cancelAll().
  fun staleMessage(ctx: Context, n: JSONObject, intent: Intent): Boolean {
    if (!message(n)) return false
    val owner = prefs(ctx).getString("owner", null) ?: return true
    return intent.getStringExtra("messageOwner") != owner
  }
  // MARK: the journal

  @Synchronized
  private fun journal(ctx: Context): List<JSONObject> {
    val raw = try { JSONArray(prefs(ctx).getString("journal", "[]")) } catch (_: Throwable) { JSONArray() }
    val now = System.currentTimeMillis()
    val owner = prefs(ctx).getString("owner", null)
    val out = ArrayList<JSONObject>()
    for (i in 0 until raw.length()) {
      val e = raw.optJSONObject(i) ?: continue
      if (message(e.optJSONObject("notification")) && (owner == null || owner != e.optString("owner"))) continue
      val ttl = if (e.optBoolean("tap")) TAP_TTL_MS else ACTION_TTL_MS
      if (now - e.optLong("at") < ttl) out.add(e)
    }
    if (out.size != raw.length()) save(ctx, out)
    return out
  }

  private fun save(ctx: Context, list: List<JSONObject>) {
    // commit, not apply: an action button's process can be gone right after.
    prefs(ctx).edit().putString("journal", JSONArray(list.takeLast(JOURNAL_MAX)).toString()).commit()
  }

  /** Writes a response down before anything acts on it; the same response twice is one entry. */
  @Synchronized
  fun record(ctx: Context, n: JSONObject, action: String, tap: Boolean): JSONObject {
    val key = "${n.optString("id")}:$action"
    val list = journal(ctx).toMutableList()
    list.firstOrNull { it.optString("key") == key }?.let { return it }
    val entry = JSONObject()
      .put("key", key)
      .put("action", action)
      .put("tap", tap)
      .put("notification", n)
      .put("owner", prefs(ctx).getString("owner", null) ?: JSONObject.NULL)
      .put("at", System.currentTimeMillis())
    list.add(entry)
    save(ctx, list)
    return entry
  }

  @Synchronized
  fun pendingCount(ctx: Context): Int = journal(ctx).count { !it.optBoolean("tap") }

  @Synchronized
  private fun has(ctx: Context, key: String): Boolean = journal(ctx).any { it.optString("key") == key }

  private fun ack(ctx: Context, key: String) {
    synchronized(this) { save(ctx, journal(ctx).filter { it.optString("key") != key }) }
    NotificationManagerCompat.from(ctx).cancel(retryId(key), 0)
    main.post {
      ackWaiters.remove(key)?.forEach { it() }
      ackWaiters.remove("*")?.let { all -> if (pendingCount(ctx) == 0) all.forEach { it() } else ackWaiters["*"] = all }
    }
  }

  fun retryId(key: String) = "push-retry:$key"

  /** Tells TS about a response (its processor reads the journal; this only wakes it). */
  fun emit(entry: JSONObject) {
    App.js?.deliver(JSONObject(entry.toString()).put("t", "phone.push").put("kind", "response").toString())
  }

  /** Calls `done(true)` once `key` is acknowledged ("*": the journal's actions are all done), or `done(false)` after `ms` (main thread). */
  fun awaitAck(ctx: Context, key: String, ms: Long, done: (Boolean) -> Unit) {
    var settled = false
    val finish = { ok: Boolean -> if (!settled) { settled = true; done(ok) } }
    if (if (key == "*") pendingCount(ctx) == 0 else !has(ctx, key)) return finish(true)
    ackWaiters.getOrPut(key) { mutableListOf() }.add { finish(true) }
    main.postDelayed({ finish(false) }, ms)
  }

  /**
   * An action TS couldn't finish while the system kept the app awake: a notice in its place with
   * Try again, in the app's language (TS sends the words with the categories). TS replaces or
   * removes it as soon as it knows more.
   */
  fun noticeUnfinished(ctx: Context, entry: JSONObject) {
    if (!has(ctx, entry.optString("key"))) return
    val words = words(ctx)
    val n = entry.optJSONObject("notification") ?: return
    val title = when (entry.optString("action")) {
      "reminder.done" -> words?.optString("failedDone")
      "reminder.snooze" -> words?.optString("failedSnooze")
      else -> words?.optString("failed")
    }?.ifEmpty { null } ?: "Couldn't finish that"
    val notice = JSONObject()
      .put("id", retryId(entry.optString("key")))
      .put("title", title)
      .put("body", n.optString("body").ifEmpty { n.optString("title") })
      .put("category", RETRY_CATEGORY)
      .put("thread", "")
      .put("data", JSONObject().put("kind", RETRY_CATEGORY).put("key", entry.optString("key")))
    show(ctx, notice, "default", emptyMap())
  }

  /** A notification tap that opened the app (through the non-exported alias, so nothing else can forge one). */
  fun opened(ctx: Context, intent: Intent?): Boolean {
    if (intent?.action != ACTION_OPEN || intent.component?.className != OPEN_ALIAS) return false
    val n = intent.getStringExtra(EXTRA_NOTIFICATION)?.let { try { JSONObject(it) } catch (_: Throwable) { null } } ?: return true
    if (staleMessage(ctx, n, intent)) return true
    val action = intent.getStringExtra(EXTRA_ACTION) ?: "default"
    NotificationManagerCompat.from(ctx).cancel(n.optString("id"), 0)
    if (n.optString("category") == RETRY_CATEGORY) {
      App.js?.deliver(JSONObject().put("t", "phone.push").put("kind", "retry").toString())
      return true
    }
    emit(record(ctx, n, action, tap = true))
    return true
  }

  private fun reply(m: JSONObject, value: Any?) {
    if (!m.has("id")) return
    App.js?.deliver(JSONObject().put("t", "phone.reply").put("id", m.get("id")).put("ok", true).put("value", value ?: JSONObject.NULL).toString())
  }

  private fun fail(m: JSONObject, message: String, code: String) {
    if (!m.has("id")) return
    App.js?.deliver(JSONObject().put("t", "phone.reply").put("id", m.get("id")).put("ok", false).put("error", message).put("code", code).toString())
  }
}

/** FCM's deliveries and token changes. */
class StellaMessagingService : FirebaseMessagingService() {
  /**
   * Expo sends Android pushes as FCM notification messages, which the Firebase SDK draws itself
   * while the app is in the background, without the category's action buttons or the app's
   * channels. The app draws every message instead.
   */
  override fun handleIntent(intent: Intent) {
    val extras = intent.extras
    if (intent.action == "com.google.android.c2dm.intent.RECEIVE" && extras != null) {
      val message = RemoteMessage(extras)
      if (message.notification != null) return Push.received(applicationContext, message)
    }
    super.handleIntent(intent)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    Push.received(applicationContext, message)
  }

  override fun onNewToken(token: String) {
    CallSystem.refreshToken(applicationContext, token)
    Push.newToken(applicationContext, token)
  }
}

/**
 * A notification's background action button (reminder Done / Snooze, Try again): journaled, the
 * notification cleared, then the app's JS (started without a window if the process was gone)
 * does it while the system keeps the process awake for the broadcast.
 */
class PushActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Push.ACTION_ACT) return
    val ctx = context.applicationContext
    val n = intent.getStringExtra(Push.EXTRA_NOTIFICATION)?.let { try { JSONObject(it) } catch (_: Throwable) { null } } ?: return
    if (Push.staleMessage(ctx, n, intent)) return
    val action = intent.getStringExtra(Push.EXTRA_ACTION) ?: return
    NotificationManagerCompat.from(ctx).cancel(n.optString("id"), 0)
    val pending = goAsync()
    if (n.optString("category") == Push.RETRY_CATEGORY) {
      App.boot(ctx, null)
      App.js?.deliver(JSONObject().put("t", "phone.push").put("kind", "retry").toString())
      Push.awaitAck(ctx, "*", WAIT_MS) { pending.finish() }
      return
    }
    val entry = Push.record(ctx, n, action, tap = false)
    App.boot(ctx, null)
    Push.emit(entry)
    Push.awaitAck(ctx, entry.optString("key"), WAIT_MS) { acked ->
      if (!acked) Push.noticeUnfinished(ctx, entry)
      pending.finish()
    }
  }

  private companion object {
    /** Under the ~10 s the system gives a `goAsync` broadcast. */
    const val WAIT_MS = 8_500L
  }
}
