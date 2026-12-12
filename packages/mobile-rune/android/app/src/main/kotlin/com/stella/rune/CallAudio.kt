package com.stella.rune

import android.content.ComponentName
import android.content.Context
import android.media.*
import android.net.Uri
import android.os.*
import android.telecom.*
import androidx.annotation.RequiresApi
import org.json.JSONArray

/** A self-managed PhoneAccount: no dialer role, contacts, call log or phone-state
 * permission. Just this app's calls. Telecom owns focus and audio routing while bound. */
class CallConnections : ConnectionService() {
  companion object {
    private const val KEY = "com.stella.rune.CALL"
    internal fun start(ctx: Context, call: PhoneCall, incoming: Boolean): Boolean {
      val telecom = ctx.getSystemService(TelecomManager::class.java) ?: return false
      val account = PhoneAccountHandle(ComponentName(ctx, CallConnections::class.java), "Stella")
      return try {
        telecom.registerPhoneAccount(PhoneAccount.builder(account, "Stella")
          .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
          .addSupportedUriScheme("stella").build())
        val details = Bundle().apply { putString(KEY, call.id) }
        if (incoming) {
          details.putParcelable(TelecomManager.EXTRA_INCOMING_CALL_ADDRESS, address())
          telecom.addNewIncomingCall(account, details)
        } else {
          telecom.placeCall(address(), Bundle().apply {
            putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, account)
            putBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS, details)
          })
        }
        true
      } catch (_: SecurityException) { false } // Platform refused this self-managed account.
      catch (_: RuntimeException) { false } // E.g. a tablet without Telecom.
    }
    private fun address() = Uri.fromParts("stella", "call", null)
  }

  private fun call(request: ConnectionRequest) = CallSystem.call?.takeIf { it.id == request.extras?.getString(KEY) }

  private fun connect(request: ConnectionRequest): Connection {
    val call = call(request) ?: return Connection.createCanceledConnection()
    if (call.connection != null) return Connection.createCanceledConnection()
    val connection = if (Build.VERSION.SDK_INT >= 34) EndpointConnection(call) else SystemConnection(call)
    call.connection = connection
    connection.apply {
      connectionProperties = Connection.PROPERTY_SELF_MANAGED
      connectionCapabilities = Connection.CAPABILITY_SUPPORT_HOLD or Connection.CAPABILITY_HOLD
      setAudioModeIsVoip(true)
      setAddress(address(), TelecomManager.PRESENTATION_ALLOWED)
      setCallerDisplayName(call.title, TelecomManager.PRESENTATION_ALLOWED)
      if (call.answered) setActive() else setRinging()
    }
    call.audio?.bound()
    if (BuildConfig.STELLA_DEV) android.util.Log.i("StellaRTC", "Telecom connected")
    return connection
  }

  override fun onCreateIncomingConnection(manager: PhoneAccountHandle?, request: ConnectionRequest) = connect(request)
  override fun onCreateOutgoingConnection(manager: PhoneAccountHandle?, request: ConnectionRequest) = connect(request)
  override fun onCreateOutgoingConnectionFailed(manager: PhoneAccountHandle?, request: ConnectionRequest) { call(request)?.audio?.fallback() }
  override fun onCreateIncomingConnectionFailed(manager: PhoneAccountHandle?, request: ConnectionRequest) { call(request)?.audio?.fallback() }
  override fun onConnectionServiceFocusLost() {
    CallSystem.call?.audio?.focus(false)
    connectionServiceFocusReleased()
  }
  override fun onConnectionServiceFocusGained() { CallSystem.call?.audio?.focus(true) }
}

@Suppress("DEPRECATION")
internal open class SystemConnection(protected val call: PhoneCall) : Connection() {
  private var systemMute = false
  override fun onAnswer() = CallSystem.answer(call)
  override fun onAnswer(videoState: Int) = onAnswer()
  override fun onReject() = CallSystem.dismiss(call)
  override fun onReject(reason: Int) = onReject()
  override fun onReject(replyMessage: String?) = onReject()
  override fun onDisconnect() = CallSystem.dismiss(call)
  override fun onAbort() = onDisconnect()
  override fun onSilence() { if (!call.answered) CallSystem.silence(call) }
  override fun onHold() { setOnHold(); call.audio?.hold(true) }
  override fun onUnhold() { setActive(); call.audio?.hold(false) }
  override fun onMuteStateChanged(muted: Boolean) {
    if (!call.answered || muted == systemMute || call !== CallSystem.call) return
    systemMute = muted
    Rtc.event("mute").put("callId", call.id).put("muted", muted).send()
  }
  override fun onCallAudioStateChanged(state: CallAudioState) {
    if (Build.VERSION.SDK_INT >= 34) return
    onMuteStateChanged(state.isMuted)
    val options = listOf(CallAudioState.ROUTE_BLUETOOTH, CallAudioState.ROUTE_WIRED_HEADSET,
      CallAudioState.ROUTE_EARPIECE, CallAudioState.ROUTE_SPEAKER)
    fun name(type: Int) = when (type) {
      CallAudioState.ROUTE_BLUETOOTH -> "bluetooth"
      CallAudioState.ROUTE_SPEAKER -> "speaker"
      else -> "earpiece"
    }
    call.audio?.report(name(state.route), options.filter { state.supportedRouteMask and it != 0 }.map(::name),
      state.route == CallAudioState.ROUTE_EARPIECE)
  }
  open fun select(route: String) {
    setAudioRoute(when (route) {
      "speaker" -> CallAudioState.ROUTE_SPEAKER
      "bluetooth" -> CallAudioState.ROUTE_BLUETOOTH
      else -> CallAudioState.ROUTE_WIRED_OR_EARPIECE
    })
  }
}

@RequiresApi(34)
private class EndpointConnection(call: PhoneCall) : SystemConnection(call) {
  private var endpoints = emptyList<CallEndpoint>()
  private var selected: CallEndpoint? = null
  private fun name(type: Int) = when (type) {
    CallEndpoint.TYPE_BLUETOOTH -> "bluetooth"
    CallEndpoint.TYPE_EARPIECE, CallEndpoint.TYPE_WIRED_HEADSET -> "earpiece"
    CallEndpoint.TYPE_SPEAKER -> "speaker"
    else -> null
  }
  private fun report() {
    // On Android 16 the first available-list callback can precede the first
    // endpoint; getCurrentCallEndpoint() is null there despite its annotation.
    val item = selected ?: return
    call.audio?.report(name(item.endpointType) ?: return, endpoints.mapNotNull { name(it.endpointType) },
      item.endpointType == CallEndpoint.TYPE_EARPIECE)
  }
  override fun onCallEndpointChanged(endpoint: CallEndpoint) { selected = endpoint; report() }
  override fun onAvailableCallEndpointsChanged(availableEndpoints: List<CallEndpoint>) {
    endpoints = availableEndpoints
    report()
  }
  override fun select(route: String) {
    val target = endpoints.firstOrNull { name(it.endpointType) == route } ?: return super.select(route)
    requestCallEndpointChange(target, call.ctx.mainExecutor, object : OutcomeReceiver<Void, CallEndpointException> {
      override fun onResult(result: Void?) { report() }
      override fun onError(error: CallEndpointException) { report() }
    })
  }
}

/** A session lasts across ICE rejoins. Use AudioManager directly only if the system
 * doesn't provide a Connection. Never leave the process in communication mode. */
@Suppress("DEPRECATION")
internal class CallAudio(private val call: PhoneCall) {
  private val am = call.ctx.getSystemService(AudioManager::class.java)
  private val pm = call.ctx.getSystemService(PowerManager::class.java)
  private val main = Handler(Looper.getMainLooper())
  private val sensor = if (pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK))
    pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "Stella:CallProximity") else null
  private val cpu = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Stella:Call")
  private var owner: String? = null
  private var available = listOf<String>()
  private var route = ""
  private var ear = false
  private var held = false
  private var focused = true
  private var direct = false
  private var before = AudioManager.MODE_NORMAL
  private var speaker = false
  private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
    .setAcceptsDelayedFocusGain(true)
    .setOnAudioFocusChangeListener({ if (direct) focus(it == AudioManager.AUDIOFOCUS_GAIN) }, main).build()
  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) { if (direct) update() }
    override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) { if (direct) update() }
  }

  // Don't rely on an unbounded lock if the app or its event loop wedges. Acquire
  // against a deadline and extend only for the same live call; close drops both now.
  private val renew = object : Runnable {
    override fun run() {
      if (CallSystem.call !== call || call.audio !== this@CallAudio) return
      cpu.acquire(600_000L)
      proximity()
      main.postDelayed(this, 300_000L)
    }
  }
  init {
    cpu.setReferenceCounted(false)
    sensor?.setReferenceCounted(false)
    main.post(renew)
    am.registerAudioDeviceCallback(devices, main)
    update()
    // A missing/disallowed PhoneAccount may never result in a ConnectionService callback.
    main.postDelayed({ if (call.audio === this && call.connection == null) fallback() }, 1500)
  }

  fun peer(peer: String) {
    owner = peer
    emit()
    applyHold()
  }

  fun focus(value: Boolean) { focused = value; applyHold() }
  fun hold(value: Boolean) { held = value; applyHold() }
  private fun applyHold() {
    if (call.audio !== this) return
    Rtc.interrupt(held || !focused)
    proximity()
  }
  private fun proximity() {
    val lock = sensor ?: return
    val want = ear && focused && !held && call.audio === this
    if (want) lock.acquire(600_000L)
    if (!want && lock.isHeld) lock.release()
  }

  fun report(current: String, options: List<String>, atEar: Boolean) {
    ear = atEar
    proximity()
    route = current
    available = (options + current).distinct()
    emit()
  }
  private fun emit() {
    val peer = owner ?: return
    Rtc.event("routes").put("peer", peer).put("route", route).put("routes", JSONArray(available)).send()
  }

  fun fallback() {
    if (direct || call.audio !== this || call.connection != null) return
    direct = true
    before = am.mode
    speaker = am.isSpeakerphoneOn
    focus(am.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
    am.mode = AudioManager.MODE_IN_COMMUNICATION
    update()
  }
  fun bound() {
    if (!direct) return
    direct = false
    am.abandonAudioFocusRequest(request)
    if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice() else {
      if (am.isBluetoothScoOn) am.stopBluetoothSco()
      am.isSpeakerphoneOn = speaker
    }
    am.mode = before
    focus(true)
  }

  private fun devices() = if (Build.VERSION.SDK_INT >= 31) am.availableCommunicationDevices
    else am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
  private fun name(type: Int?) = when (type) {
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET -> "bluetooth"
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, AudioDeviceInfo.TYPE_USB_HEADSET,
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> "earpiece"
    else -> null
  }
  private fun update() {
    val options = devices().mapNotNull { name(it.type) }
    val current = if (Build.VERSION.SDK_INT >= 31) am.communicationDevice?.type else when {
      am.isBluetoothScoOn -> AudioDeviceInfo.TYPE_BLUETOOTH_SCO
      am.isSpeakerphoneOn -> AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
      am.isWiredHeadsetOn -> AudioDeviceInfo.TYPE_WIRED_HEADSET
      else -> AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
    }
    report(name(current) ?: options.firstOrNull() ?: "speaker", options, current == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
  }
  fun select(value: String) {
    call.connection?.let { it.select(value); return }
    fallback()
    if (Build.VERSION.SDK_INT >= 31) {
      devices().firstOrNull { name(it.type) == value }?.let { am.setCommunicationDevice(it) }
    } else {
      if (value == "bluetooth") am.startBluetoothSco() else if (am.isBluetoothScoOn) am.stopBluetoothSco()
      am.isSpeakerphoneOn = value == "speaker"
    }
    update()
    main.postDelayed({ if (direct) update() }, 500)
  }

  fun close() {
    main.removeCallbacks(renew)
    am.unregisterAudioDeviceCallback(devices)
    owner = null
    bound()
    if (sensor?.isHeld == true) sensor.release()
    if (cpu.isHeld) cpu.release()
  }
}