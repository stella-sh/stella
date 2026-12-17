package com.stella.rune

import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import org.json.JSONObject

/**
 * The screen kept on (the window's FLAG_KEEP_SCREEN_ON) while anything asks for it, each by its
 * own reason: realtime voice (VoicePeer), dictation (Mic), and the TS side's `keepAwake {reason, on}`
 * (ui/native/keep-awake.ts: watching a task run). The screen sleeps again as soon as the last reason
 * lets go; the flag only acts while the window is on screen, so the app going away lets it sleep.
 * The iOS twin is ios/StellaRune/KeepAwake.swift.
 */
object KeepAwake {
  private val main = Handler(Looper.getMainLooper())
  private val reasons = mutableSetOf<String>()

  fun handle(m: JSONObject): Boolean {
    if (m.optString("cmd") != "keepAwake") return false
    val reason = m.optString("reason").ifEmpty { return false }
    set(reason, m.optBoolean("on", false))
    return true
  }

  fun set(reason: String, on: Boolean) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      main.post { set(reason, on) }
      return
    }
    val changed = if (on) reasons.add(reason) else reasons.remove(reason)
    if (changed) apply("${if (on) "+" else "-"}$reason")
  }

  /** A new activity (a restart) takes the holds that are still on. */
  fun attach(activity: MainActivity) {
    if (reasons.isNotEmpty()) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
  }

  private fun apply(why: String) {
    val window = App.activity?.window ?: return
    if (reasons.isEmpty()) window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    else window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    val held = (window.attributes.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0
    AppLog.write("info", "[keepAwake] $why: keepScreenOn=$held holds=[${reasons.sorted().joinToString(",")}]")
  }
}