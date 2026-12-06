package com.stella.rune

import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Rational
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout

/**
 * Picture in Picture for the app's playing video (Videos.kt). The app's whole UI is one Rune view,
 * which means nothing in a window a few centimetres wide, so the system's window shows the clip
 * alone: while it is in Picture in Picture a black frame covers the activity with the clip's own
 * [SurfaceView] in it, letterboxed, and the same decoder draws there instead of into the engine
 * (no second decoder, no restart). The Rune view lets its surface go meanwhile and draws again when
 * the app is back.
 *
 * - While a video with sound plays, the activity's Picture in Picture params follow it: its aspect
 *   ratio (clamped to what Android allows), a play/pause button, and (Android 12+) auto-enter on the
 *   way home; nothing playing turns auto-enter off. Before Android 12 [userLeaving] enters it.
 * - Ends: back to the app ([Videos.exitPip] `restored`: the UI opens the clip's viewer where it is),
 *   or the window was dismissed (the clip pauses). The JS hears `phone.media` `pip` / `restore`.
 *
 * Main thread throughout.
 */
@SuppressLint("StaticFieldLeak") // the cover belongs to the activity on screen; it goes with it (uncover, detach)
object Pip {
  const val ACTION_TOGGLE = "com.stella.rune.PIP_TOGGLE"
  /** Android's limits for a Picture in Picture window's aspect ratio. */
  private val WIDEST = Rational(239, 100)
  private val TALLEST = Rational(100, 239)

  private var frame: PipFrame? = null
  /** The activity this Picture in Picture belongs to (its window, its cover), from cover or entry until it ends. */
  private var owner: MainActivity? = null
  /** The window is in Picture in Picture now. */
  private var active = false
  /** It just left Picture in Picture: the next resume is a return to the app, the next stop a dismissal. */
  private var exiting = false
  /** The params last set, so a change sets them again only when they differ. */
  private var setKey: String? = null

  /** The playing video changed (started, paused, sized, gone): the params follow it. */
  fun changed() {
    val a = App.activity ?: return
    frame?.let { f -> Videos.front()?.let { f.size(it.width, it.height) } }
    val params = params(a) ?: return
    try {
      a.setPictureInPictureParams(params.first)
      setKey = params.second
    } catch (t: Throwable) {
      AppLog.write("warn", "[pip] params: ${t.message}")
    }
  }

  /**
   * The activity is new (first, or recreated after the one before was destroyed): its params are set
   * afresh, so auto-enter is on again for a clip that plays. Born inside the Picture in Picture window
   * (recreated while in it), it covers itself and the clip draws into its new surface; otherwise the
   * clips draw for the engine again while the app is on screen.
   */
  fun attach(a: MainActivity) {
    setKey = null
    if (a.isInPictureInPictureMode) {
      owner = a
      exiting = false
      active = true
      if (cover(a, again = true)) Videos.pipShown()
    } else if (App.onScreen) {
      Videos.appReturned()
    }
    changed()
  }

  /** The cover is up over this activity (its Rune view stays without a surface until it comes down). */
  fun covers(a: MainActivity) = frame?.context === a

  private fun params(a: Activity): Pair<PictureInPictureParams, String>? {
    val front = Videos.front()
    val playing = front?.playing == true
    val auto = playing && !active && App.onScreen
    val ratio = front?.takeIf { it.width > 0 && it.height > 0 }?.let { clamp(Rational(it.width, it.height)) }
    val hint = ratio?.let { hint(a, it) }
    val key = "$ratio|${front != null}|$playing|$auto|$hint"
    if (key == setKey) return null
    val b = PictureInPictureParams.Builder()
    if (ratio != null) b.setAspectRatio(ratio)
    b.setActions(if (front != null) listOf(toggle(a, playing)) else emptyList())
    // The fitted clip in the full window, which is where the cover draws it: the window shrinks onto it.
    if (hint != null) b.setSourceRectHint(hint)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      b.setAutoEnterEnabled(auto)
      // A video: the system crossfades a resize rather than stretching a stale frame.
      b.setSeamlessResizeEnabled(false)
    }
    return b.build() to key
  }

  private fun clamp(r: Rational): Rational = when {
    r.toFloat() > WIDEST.toFloat() -> WIDEST
    r.toFloat() < TALLEST.toFloat() -> TALLEST
    else -> r
  }

  private fun hint(a: Activity, r: Rational): Rect? {
    // The full window's, where the cover draws the clip (not the small one while in Picture in Picture).
    val bounds = a.windowManager.maximumWindowMetrics.bounds
    val w = bounds.width()
    val h = bounds.height()
    if (w <= 0 || h <= 0) return null
    val fw: Int
    val fh: Int
    if (r.toFloat() > w.toFloat() / h) {
      fw = w
      fh = (w / r.toFloat()).toInt()
    } else {
      fh = h
      fw = (h * r.toFloat()).toInt()
    }
    val l = (w - fw) / 2
    val t = (h - fh) / 2
    return Rect(l, t, l + fw, t + fh)
  }

  private fun toggle(a: Activity, playing: Boolean): RemoteAction {
    val intent = Intent(a, PipActionReceiver::class.java).setAction(ACTION_TOGGLE)
    val pending = PendingIntent.getBroadcast(a, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val title = a.getString(if (playing) androidx.media3.session.R.string.media3_controls_pause_description else androidx.media3.session.R.string.media3_controls_play_description)
    val icon = Icon.createWithResource(a, if (playing) R.drawable.ic_pip_pause else R.drawable.ic_pip_play)
    return RemoteAction(icon, title, title, pending)
  }

  /** Before Android 12: leaving the app (Home, Recents) with a video playing enters Picture in Picture. */
  fun userLeaving(a: MainActivity) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S || active) return
    if (Videos.front()?.playing != true) return
    changed()
    val params = params(a)?.first ?: PictureInPictureParams.Builder().build()
    val entered = try { a.enterPictureInPictureMode(params) } catch (t: Throwable) {
      AppLog.write("warn", "[pip] enter: ${t.message}")
      false
    }
    // The cover is up before the window shrinks, so the shrinking window is the clip.
    if (entered) cover(a)
  }

  /** Android 15+: the window is about to shrink into Picture in Picture; the cover goes up first. */
  fun transitioning(a: MainActivity) {
    if (Videos.front()?.playing == true) cover(a)
  }

  fun modeChanged(a: MainActivity, inPip: Boolean) {
    if (inPip) {
      exiting = false
      active = true
      owner = a
      if (!cover(a)) return
      Videos.pipShown()
      changed()
      return
    }
    if (!active) return
    active = false
    exiting = true
    // Already stopped: the window was dismissed. Otherwise the next resume (back to the app) or stop (dismissed) says.
    if (!a.lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) stopped(a)
  }

  /** The activity resumed: back from Picture in Picture, or a cover that never became a window comes down. */
  fun resumed(a: MainActivity) {
    if (exiting) {
      exiting = false
      uncover(a)
      Videos.exitPip(Videos.PipEnd.RESTORE)
    } else if (!active && frame != null) {
      uncover(a)
      Videos.exitPip(Videos.PipEnd.LEAVE)
    }
    changed()
  }

  /** The activity stopped: a Picture in Picture window that just ended was dismissed. */
  fun stopped(a: MainActivity) {
    if (exiting) {
      exiting = false
      uncover(a)
      Videos.exitPip(Videos.PipEnd.DISMISS)
    } else if (!active && frame != null) {
      // Covered for a Picture in Picture that didn't happen (turned off for the app): it plays on, sound only.
      uncover(a)
      Videos.exitPip(Videos.PipEnd.LEAVE)
    }
  }

  /**
   * The activity is going (recreated, or destroyed for good): its Picture in Picture ends with it. Its
   * cover and the SurfaceView in it go, the clip's decoder lets that surface go (sound plays on), and
   * the UI hears the window ended. A recreated activity that is still in the window starts it again
   * ([attach]); one that isn't draws the clip in the app.
   */
  fun detach(a: MainActivity) {
    val f = frame?.takeIf { it.context === a }
    if (f == null && owner !== a) return
    if (f != null) {
      (f.parent as? ViewGroup)?.removeView(f)
      frame = null
    }
    val had = active || exiting || f != null
    owner = null
    active = false
    exiting = false
    setKey = null
    if (had) Videos.exitPip(Videos.PipEnd.GONE)
  }

  /** The clip's own surface over the app, black around it; the Rune view lets its surface go. */
  private fun cover(a: MainActivity, again: Boolean = false): Boolean {
    if (frame != null) return true
    val front = Videos.front() ?: return false
    val f = PipFrame(a)
    f.size(front.width, front.height)
    if (!Videos.enterPip(f.surface, again)) return false
    frame = f
    owner = a
    a.root.addView(f, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    f.bringToFront()
    a.rune.enterBackground()
    a.rune.visibility = View.INVISIBLE
    return true
  }

  private fun uncover(a: MainActivity) {
    if (owner === a) owner = null
    val f = frame ?: return
    frame = null
    a.rune.visibility = View.VISIBLE
    if (App.onScreen) a.rune.enterForeground()
    (f.parent as? ViewGroup)?.removeView(f)
  }

  /** Black, with the clip's surface centred in it at the clip's shape. */
  private class PipFrame(ctx: Context) : FrameLayout(ctx) {
    // Above the window: the black frame around it (drawn in the window) never covers it.
    val surface = SurfaceView(ctx).apply { setZOrderOnTop(true) }
    private var ratio = 16f / 9f

    init {
      setBackgroundColor(Color.BLACK)
      // Touches never reach the app under it.
      isClickable = true
      addView(surface, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    }

    fun size(w: Int, h: Int) {
      if (w <= 0 || h <= 0) return
      val r = w.toFloat() / h
      if (r == ratio) return
      ratio = r
      requestLayout()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
      val w = MeasureSpec.getSize(widthMeasureSpec)
      val h = MeasureSpec.getSize(heightMeasureSpec)
      setMeasuredDimension(w, h)
      var fw = w
      var fh = (w / ratio).toInt()
      if (fh > h) {
        fh = h
        fw = (h * ratio).toInt()
      }
      surface.measure(MeasureSpec.makeMeasureSpec(fw, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(fh, MeasureSpec.EXACTLY))
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
      val l = (right - left - surface.measuredWidth) / 2
      val t = (bottom - top - surface.measuredHeight) / 2
      surface.layout(l, t, l + surface.measuredWidth, t + surface.measuredHeight)
    }
  }
}

/** Picture in Picture's play / pause button (only the app's own PendingIntent reaches it). */
class PipActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Pip.ACTION_TOGGLE) Videos.togglePip()
  }
}