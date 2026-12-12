package com.stella.rune

import android.Manifest
import android.app.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.*
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationCompat
import androidx.core.app.Person

internal object CallNotice {
  const val INCOMING = "incoming-calls"
  private const val ONGOING = "ongoing-calls"
  private const val RING = 0x5DCA
  const val ACTIVE = 0x5DCB
  const val ID = "callId"
  const val ANSWER = "answer"
  private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

  private fun build(item: PhoneCall, ringing: Boolean): Notification {
    val ctx = item.ctx
    val nm = ctx.getSystemService(NotificationManager::class.java)
    val channel = if (ringing) INCOMING else ONGOING
    val label = if (ringing) CallSystem.word(ctx, "incoming", "Incoming call") else CallSystem.word(ctx, "ongoing", "Call in progress")
    nm.createNotificationChannel(NotificationChannel(channel, label,
      if (ringing) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_LOW).apply {
      setShowBadge(false)
      if (ringing) {
        setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build())
        enableVibration(true)
      } else setSound(null, null)
    })
    fun open(action: String) = PendingIntent.getActivity(ctx, item.id.hashCode(),
      Intent(ctx, CallActivity::class.java).setAction(action).putExtra(ID, item.id), FLAGS)
    val dismiss = PendingIntent.getBroadcast(ctx, item.id.hashCode(), Intent(ctx, CallAction::class.java)
      .putExtra(ID, item.id).setAction(if (ringing) "decline" else "end"), FLAGS)
    val person = Person.Builder().setName(item.title.ifBlank { "Stella" }).setImportant(true).build()
    val notice = NotificationCompat.Builder(ctx, channel)
      .setSmallIcon(R.drawable.ic_stat_stella)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setContentTitle(person.name).setContentText(label)
      .setContentIntent(open("show"))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
    if (ringing) {
      notice.setStyle(NotificationCompat.CallStyle.forIncomingCall(person, dismiss, open(ANSWER)))
        .setPriority(NotificationCompat.PRIORITY_MAX)
        .setDeleteIntent(dismiss)
        .setTimeoutAfter(maxOf(1, item.until - System.currentTimeMillis()))
      // CallStyle requires a full-screen *intent* even when full-screen display
      // is denied. On Android 14+ the OS then falls back to a heads-up alert.
      notice.setFullScreenIntent(open("lock"), true)
    } else {
      notice.setStyle(NotificationCompat.CallStyle.forOngoingCall(person, dismiss))
        .setUsesChronometer(true).setSilent(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    }
    return notice.build().also { if (ringing) it.flags = it.flags or Notification.FLAG_INSISTENT }
  }
  fun incoming(item: PhoneCall): Boolean = try {
    item.ctx.getSystemService(NotificationManager::class.java).notify(RING, build(item, true))
    true
  } catch (_: RuntimeException) { false }
  fun ongoing(item: PhoneCall) = build(item, false)
  fun cancel(ctx: Context) { ctx.getSystemService(NotificationManager::class.java).cancel(RING) }
}

/** Only an explicit answer or outgoing call starts microphone service. Camera is
 * deliberately foreground-only. Tapping the ongoing notification returns to the call. */
class CallService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val call = CallSystem.call
    if (call == null || !call.answered) stopSelf(startId)
    else try {
      startForeground(CallNotice.ACTIVE, CallNotice.ongoing(call),
        ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
    } catch (_: RuntimeException) {
      call.service = false
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }
  override fun onTaskRemoved(rootIntent: Intent?) {
    if (rootIntent?.component?.className == MainActivity::class.java.name) {
      CallSystem.call?.let { CallSystem.dismiss(it) }
    }
    super.onTaskRemoved(rootIntent)
  }
}

class CallAction : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    val item = CallSystem.lookup(ctx, intent.getStringExtra(CallNotice.ID)) ?: return
    if ((intent.action == "end") != item.answered) return
    val pending = goAsync()
    CallSystem.dismiss(item)
    // Keep a cold JS runtime alive for the decline round trip.
    Handler(Looper.getMainLooper()).postDelayed({ pending.finish() }, 8000)
  }
}

/** A private, call-only task over the keyguard. An unlocked notification tap opens
 * Rune; answering while locked never shows the inbox or bypasses the keyguard. */
class CallActivity : ComponentActivity() {
  private var item: PhoneCall? = null
  private var answer = false
  private var asking = false
  private var resumed = false
  private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
    asking = false
    val target = item ?: return@registerForActivityResult
    if (ok) act() else CallSystem.dismiss(target)
  }
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    setInheritShowWhenLocked(false)
    receive(intent)
  }
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    receive(intent)
  }
  private fun receive(intent: Intent) {
    val next = CallSystem.lookup(this, intent.getStringExtra(CallNotice.ID)) ?: return finish()
    item = next
    next.activity = this
    answer = intent.action == CallNotice.ANSWER
    render()
    act()
  }
  override fun onResume() { super.onResume(); resumed = true; act() }
  override fun onPause() { resumed = false; super.onPause() }
  override fun onDestroy() {
    item?.let { if (it.activity === this) it.activity = null }
    super.onDestroy()
  }

  private fun act() {
    val target = item ?: return
    if (!resumed || isFinishing || asking || target !== CallSystem.call) return
    val locked = getSystemService(KeyguardManager::class.java).isKeyguardLocked
    if (answer && !target.answered) {
      if (!Mic.granted(this)) {
        asking = true
        permission.launch(Manifest.permission.RECORD_AUDIO)
        return
      }
      CallSystem.answer(target)
    }
    if (!locked) {
      if (!answer) CallSystem.show(target)
      startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      finish()
    }
  }

  internal fun render() {
    val call = item ?: return
    val live = call.answered
    val title = call.title.ifBlank { "Stella" }
    val label = if (live) CallSystem.word(this, "ongoing", "Call in progress") else CallSystem.word(this, "incoming", "Incoming call")
    fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    fun space(weight: Float) = LinearLayout.LayoutParams(0, 0, weight)
    fun circle(color: Int) = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(color) }
    fun text(value: String, size: Int, color: Int) = TextView(this).apply {
      text = value; textSize = size.toFloat(); gravity = Gravity.CENTER; setTextColor(color)
      maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END
    }
    val panel = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setBackgroundColor(Color.rgb(20, 22, 30))
      setOnApplyWindowInsetsListener { _, insets ->
        val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        setPadding(dp(24) + bars.left, bars.top + dp(12), dp(24) + bars.right, bars.bottom + dp(12))
        insets
      }
    }
    val compact = resources.configuration.screenHeightDp < 500
    val size = if (compact) 64 else 108
    panel.addView(Space(this), space(1f))
    panel.addView(text("Stella  ·  $label", 16, Color.rgb(193, 197, 212)))
    panel.addView(Space(this), space(0.45f))
    panel.addView(text(String(Character.toChars(title.codePointAt(0))).uppercase(), size / 2, Color.WHITE).apply {
      background = circle(Color.rgb(80, 84, 146))
    }, dp(size), dp(size))
    panel.addView(text(title, if (compact) 24 else 32, Color.WHITE).apply {
      setPadding(0, dp(12), 0, 0); setTypeface(typeface, Typeface.BOLD)
    })
    panel.addView(Space(this), space(2f))
    val controls = LinearLayout(this).apply { gravity = Gravity.CENTER }
    fun button(value: String, icon: Int, color: Int, fn: () -> Unit) {
      val column = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
        contentDescription = value
        setOnClickListener { fn() }
      }
      val dim = if (compact) 52 else 68
      column.addView(ImageView(this).apply {
        background = circle(color); setImageResource(icon); setColorFilter(Color.WHITE)
        scaleType = ImageView.ScaleType.FIT_CENTER
        setPadding(dp(dim / 4), dp(dim / 4), dp(dim / 4), dp(dim / 4))
      }, dp(dim), dp(dim))
      column.addView(text(value, 15, Color.WHITE).apply { setPadding(0, dp(8), 0, 0) })
      controls.addView(column, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    }
    button(if (live) CallSystem.word(this, "end", "End call") else CallSystem.word(this, "decline", "Decline"),
      R.drawable.ic_call_end, Color.rgb(208, 57, 64)) { CallSystem.dismiss(call) }
    if (!live) button(CallSystem.word(this, "answer", "Answer"), R.drawable.ic_call_answer, Color.rgb(18, 151, 92)) {
      answer = true
      act()
    }
    panel.addView(controls, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    panel.addView(Space(this), space(0.5f))
    setContentView(panel)
  }
}