package com.stella.rune

import android.Manifest
import android.content.pm.PackageManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject.send() { App.js?.deliver(toString()) }

/** rtc.* bridge. All lifecycle transitions and checks of current peer are on main. */
internal object Rtc {
  private var current: CallMedia? = null
  var stage = false
    private set
  private fun stage(on: Boolean) {
    stage = on
    App.activity?.applySystemBars()
    App.activity?.let { if (on) it.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      else it.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
  }
  val active get() = current != null || CallSystem.answered

  fun event(kind: String) = JSONObject().put("t", "phone.rtc").put("kind", kind)

  fun reply(m: JSONObject, value: Any?) {
    if (!m.isNull("id")) JSONObject().put("t", "phone.reply").put("id", m.get("id"))
      .put("ok", true).put("value", value ?: JSONObject.NULL).send()
  }

  fun fail(m: JSONObject, code: String = "failed") {
    if (!m.isNull("id")) JSONObject().put("t", "phone.reply").put("id", m.get("id"))
      .put("ok", false).put("error", "RTC: $code").put("code", code).send()
  }

  fun stale(m: JSONObject) = fail(m, "closed")

  fun handle(m: JSONObject): Boolean {
    val cmd = m.optString("cmd")
    if (!cmd.startsWith("rtc.")) return false
    when (cmd) {
      "rtc.init" -> reply(m, JSONObject().put("version", 1))
      "rtc.stage" -> stage(m.optBoolean("expanded"))
      "rtc.register" -> CallSystem.register(m)
      "rtc.ring" -> CallSystem.ring(m)
      "rtc.open" -> open(m)
      "rtc.close" -> {
        val media = current
        if (media == null || media.peer == m.optString("peer")) end(m.optString("callId"))
      }
      else -> {
        val media = current
        if (media == null || media.peer != m.optString("peer")) stale(m)
        else when (cmd) {
          "rtc.audio" -> media.audio(m)
          "rtc.route" -> CallSystem.route(m.optString("route"))
          "rtc.camera" -> if (m.optBoolean("on")) CallCameraPermission.ensure { ok ->
            if (media !== current) stale(m) else if (!ok || !App.onScreen) fail(m, "denied") else media.camera(m)
          } else media.camera(m)
          "rtc.tiles" -> media.arrange(m.optJSONArray("tiles") ?: JSONArray())
          "rtc.offer", "rtc.answer", "rtc.respond", "rtc.retire" -> media.negotiate(m)
          else -> fail(m, "unsupported")
        }
      }
    }
    return true
  }

  private fun open(m: JSONObject) {
    val id = m.optString("callId")
    val peer = m.optString("peer")
    if (peer.isBlank() || id.isBlank() || VoicePeer.isActive) return fail(m, "busy")
    val before = current
    if (before != null && before.callId != id) end(before.callId) else before?.close()
    val next = CallMedia(peer, id)
    current = next
    CallSystem.accept(m)
    Mic.ensurePermission { ok, _ ->
      if (current !== next) return@ensurePermission stale(m)
      if (!ok) {
        end(id)
        return@ensurePermission fail(m, "denied")
      }
      Playback.pauseAll()
      Mic.holdForVoice()
      next.open(m)
      next.visible(App.onScreen)
      CallSystem.connected(peer)
    }
  }

  fun end(id: String) {
    if (current?.callId == id) {
      current?.close()
      current = null
    }
    CallSystem.finish(id)
  }

  fun reset() {
    if (stage) stage(false)
    current?.close()
    current = null
    CallSystem.reset()
  }

  fun interrupt(hold: Boolean) { current?.interrupt(hold) }
  fun visible(on: Boolean) {
    current?.visible(on)
    CallSystem.visible(on)
  }
  fun attach(root: FrameLayout) {
    if (stage) stage(true)
    if (root === App.activity?.root) current?.arrange()
  }
  fun detach(root: FrameLayout) { current?.detach(root) }
}

/** CAMERA is declared for WebRTC. Android now also requires its grant for the
 * composer's ACTION_IMAGE_CAPTURE. No prompt before an explicit camera action. */
internal object CallCameraPermission {
  private var owner: ComponentActivity? = null
  private var launcher: ActivityResultLauncher<String>? = null
  private val pending = mutableListOf<(Boolean) -> Unit>()

  fun register(activity: ComponentActivity) {
    owner = activity
    launcher = activity.registerForActivityResult(ActivityResultContracts.RequestPermission(), ::complete)
  }

  fun detach(activity: ComponentActivity) {
    if (owner !== activity) return
    owner = null
    launcher = null
    if (!activity.isChangingConfigurations) complete(false)
  }

  fun ensure(done: (Boolean) -> Unit) {
    if (App.appContext.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) return done(true)
    val target = launcher ?: return done(false)
    pending.add(done)
    if (pending.size == 1) try { target.launch(Manifest.permission.CAMERA) } catch (_: IllegalStateException) { complete(false) }
  }

  private fun complete(granted: Boolean) {
    val waiters = pending.toList()
    pending.clear()
    waiters.forEach { it(granted) }
  }
}