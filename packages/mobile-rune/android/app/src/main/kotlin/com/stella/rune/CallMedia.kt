package com.stella.rune

import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
import org.webrtc.RtpTransceiver.RtpTransceiverInit
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** One negotiation queue on the JS side; one worker for JNI on this side. Never wait on
 * Android's main thread or on one of WebRTC's own (network, signalling, capture) threads. */
internal class CallMedia(val peer: String, val callId: String) {
  companion object {
    private val ui = Handler(Looper.getMainLooper())
    private val worker by lazy { Handler(HandlerThread("Stella RTC").apply { start() }.looper) }
    private val factory by lazy {
      val context = App.appContext
      PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
        .createInitializationOptions())
      // Shut off native debug output too: an injected logger alone only mutes
      // Java. Never forward ICE, SDP or device identifiers, even to logcat.
      Logging.enableLogToDebugOutput(Logging.Severity.LS_NONE)
      val device = JavaAudioDeviceModule.builder(context).setEnableVolumeLogger(false).createAudioDeviceModule()
      try {
        PeerConnectionFactory.builder().setAudioDeviceModule(device)
          .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
          .setVideoDecoderFactory(decoders())
          .createPeerConnectionFactory()
      } finally { device.release() }
    }
    // Goldfish's VP8 MediaCodec keeps counting decoded frames but stops delivering
    // them when a second offer reconfigures the decoder. Use libvpx on that codec;
    // phones keep hardware decoding and the SDK's automatic software fallback.
    private fun decoders(): VideoDecoderFactory {
      val platform = DefaultVideoDecoderFactory(egl.eglBaseContext)
      val goldfish = android.media.MediaCodecList(android.media.MediaCodecList.REGULAR_CODECS)
        .codecInfos.any { it.name == "c2.goldfish.vp8.decoder" }
      if (!goldfish) return platform
      val software = SoftwareVideoDecoderFactory()
      return object : VideoDecoderFactory {
        override fun getSupportedCodecs(): Array<VideoCodecInfo> = platform.supportedCodecs
        override fun createDecoder(info: VideoCodecInfo): VideoDecoder? =
          if (info.name.equals("VP8", ignoreCase = true)) software.createDecoder(info) else platform.createDecoder(info)
      }
    }
    private val egl by lazy { EglBase.create() }
  }

  // Main thread: views never hold JNI track handles. A stale peer can't finish an open,
  // answer an old permission prompt, render over a new call, or change the new call's state.
  private var tiles: CallTiles? = null
  private var layout = JSONArray()
  private var rendering: EglBase.Context? = null
  private var mirror = true
  @Volatile private var disposed = false

  fun arrange(items: JSONArray = layout) {
    layout = items
    val root = App.activity?.root
    val context = rendering
    if (root == null || context == null || !App.onScreen || items.length() == 0) {
      detach()
      return
    }
    if (tiles?.root !== root) {
      detach()
      tiles = CallTiles(root, context) { mid -> Rtc.event("tap").put("mid", mid).put("peer", peer).send() }
    }
    val sinks = tiles!!.place(items, mirror)
    submit { bind(sinks) }
  }

  fun detach(root: android.widget.FrameLayout? = null) {
    val old = tiles ?: return
    if (root != null && old.root !== root) return
    tiles = null
    old.close()
    submit { bind(emptyMap()) }
  }

  fun close() {
    detach()
    disposed = true
    worker.post {
      stopCamera()
      bind(emptyMap())
      connection?.dispose()
      mic?.dispose()
      source?.dispose()
      camera?.dispose()
      videoSource?.dispose()
      texture?.dispose()
    }
  }

  private fun submit(request: JSONObject? = null, action: () -> Any?) {
    worker.post {
      val result = runCatching { check(!disposed); action() }
      if (request != null) ui.post {
        if (disposed) Rtc.stale(request)
        else result.fold({ Rtc.reply(request, it) }, {
          if (BuildConfig.STELLA_DEV) AppLog.write("warn", "rtc ${request.optString("cmd")}: ${it.javaClass.simpleName}")
          Rtc.fail(request)
        })
      }
    }
  }

  // Worker only from here (except SDK callbacks).
  private var connection: PeerConnection? = null
  private val pc get() = checkNotNull(connection)
  private var source: AudioSource? = null
  private var mic: AudioTrack? = null
  private var muted = false
  private var deaf = false
  private var suspended = false
  private var videoSource: VideoSource? = null
  private var camera: VideoTrack? = null
  private var cameraMid: String? = null
  private var capture: CameraVideoCapturer? = null
  private var texture: SurfaceTextureHelper? = null
  private var wantCamera = false
  private var front = true
  private var visible = true
  private var receivers = emptyMap<String, MediaStreamTrack>()
  private var sinks = emptyMap<String, VideoTile>()

  private fun state(s: String) = ui.post {
    if (!disposed) {
      if (BuildConfig.STELLA_DEV) AppLog.write("info", "rtc connection $s")
      Rtc.event("connection").put("peer", peer).put("state", s).send()
    }
  }

  private val observer = object : PeerConnection.Observer {
    override fun onConnectionChange(value: PeerConnection.PeerConnectionState) {
      if (value != PeerConnection.PeerConnectionState.NEW) state(value.name.lowercase())
    }
    override fun onSignalingChange(value: PeerConnection.SignalingState) {}
    override fun onIceConnectionChange(value: PeerConnection.IceConnectionState) {}
    override fun onIceConnectionReceivingChange(value: Boolean) {}
    override fun onIceGatheringChange(value: PeerConnection.IceGatheringState) {}
    override fun onIceCandidate(value: IceCandidate) {}
    override fun onIceCandidatesRemoved(values: Array<out IceCandidate>) {}
    override fun onAddStream(value: MediaStream) {}
    override fun onRemoveStream(value: MediaStream) {}
    override fun onDataChannel(value: DataChannel) {}
    override fun onRenegotiationNeeded() {}
  }

  fun open(m: JSONObject) = submit(m) {
    val list = m.getJSONArray("iceServers")
    val servers = (0 until list.length()).map { i ->
      val server = list.getJSONObject(i)
      val urls = server.getJSONArray("urls")
      PeerConnection.IceServer.builder((0 until urls.length()).map(urls::getString))
        .setUsername(server.optString("username")).setPassword(server.optString("credential")).createIceServer()
    }
    val config = PeerConnection.RTCConfiguration(servers).apply {
      sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
      bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
      continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
    }
    connection = factory.createPeerConnection(config, observer)
    source = factory.createAudioSource(MediaConstraints())
    mic = factory.createAudioTrack("mic", source)
    muted = m.optBoolean("muted")
    deaf = m.optBoolean("deafened")
    updateAudio()
    pc.addTransceiver(mic, RtpTransceiverInit(SEND_ONLY))
    ui.post { if (!disposed) { rendering = egl.eglBaseContext; arrange() } }
    if (BuildConfig.STELLA_DEV) stats()
    null
  }

  fun audio(m: JSONObject) = submit {
    muted = m.optBoolean("muted")
    deaf = m.optBoolean("deafened")
    updateAudio()
  }

  fun interrupt(hold: Boolean) = submit {
    suspended = hold
    updateAudio()
    updateCamera()
  }

  private fun updateAudio() {
    val receive = !deaf && !suspended
    mic?.setEnabled(receive && !muted)
    // Gate playout at the device as well: new arrivals must be silent even before
    // setRemoteDescription completes and we learn which tracks they are.
    connection?.setAudioPlayout(receive)
    connection?.setAudioRecording(!suspended)
    receivers.values.filterIsInstance<AudioTrack>().forEach { it.setEnabled(receive) }
  }

  private fun track(mid: String) = if (mid == "self") camera else receivers[mid] as? VideoTrack

  private fun bind(next: Map<String, VideoTile>) {
    for ((mid, sink) in sinks) if (next[mid] !== sink) track(mid)?.removeSink(sink)
    for ((mid, sink) in next) if (sinks[mid] !== sink) track(mid)?.addSink(sink)
    sinks = next
    sample()
  }

  /** getTransceivers disposes the last list including its track wrappers. Unbind sinks
   * first; keep the native track attached only while the corresponding tile is visible. */
  private fun refresh(): List<RtpTransceiver> {
    val previous = sinks
    bind(emptyMap())
    val transceivers = pc.transceivers
    receivers = transceivers.mapNotNull { t ->
      val mid = t.mid ?: return@mapNotNull null
      if (t.direction == SEND_ONLY || t.isStopped) return@mapNotNull null
      t.receiver.track()?.let { mid to it }
    }.toMap()
    updateAudio()
    bind(previous)
    return transceivers
  }

  private fun sdp(start: (SdpObserver) -> Unit): SessionDescription? {
    val done = CompletableFuture<SessionDescription?>()
    start(object : SdpObserver {
      override fun onCreateSuccess(value: SessionDescription) { done.complete(value) }
      override fun onSetSuccess() { done.complete(null) }
      override fun onCreateFailure(error: String) { done.completeExceptionally(IllegalStateException()) }
      override fun onSetFailure(error: String) { done.completeExceptionally(IllegalStateException()) }
    })
    return done.get(5, TimeUnit.SECONDS)
  }

  fun negotiate(m: JSONObject) = submit(m) {
    val cmd = m.getString("cmd")
    if (cmd == "rtc.answer" || cmd == "rtc.respond") {
      val type = if (cmd == "rtc.answer") SessionDescription.Type.ANSWER else SessionDescription.Type.OFFER
      sdp { pc.setRemoteDescription(it, SessionDescription(type, m.getString("sdp"))) }
      refresh()
      if (cmd == "rtc.answer") return@submit null
    }
    if (cmd == "rtc.retire") {
      val a = m.getJSONArray("mids")
      val mids = (0 until a.length()).map(a::getString)
      refresh().filter { it.mid in mids }.forEach { it.stopStandard() }
      if (cameraMid in mids) cameraMid = null
    }
    val video = m.optString("media") == "camera"
    if (cmd == "rtc.offer" && video && cameraMid == null) {
      val encoding = RtpParameters.Encoding(null, true, 1.0).apply {
        maxBitrateBps = 650_000
        maxFramerate = 24
      }
      pc.addTransceiver(checkNotNull(camera), RtpTransceiverInit(SEND_ONLY, emptyList(), listOf(encoding)))
    }
    val desc = checkNotNull(sdp {
      if (cmd == "rtc.respond") pc.createAnswer(it, MediaConstraints()) else pc.createOffer(it, MediaConstraints())
    })
    sdp { pc.setLocalDescription(it, desc) }
    val result = JSONObject().put("sdp", desc.description)
    val current = refresh()
    if (cmd == "rtc.offer") {
      val id = if (video) "camera" else "mic"
      val mid = checkNotNull(current.last { !it.isStopped && it.sender.track()?.id() == id }.mid)
      result.put("mid", mid)
      if (video) cameraMid = mid
    }
    result
  }

  fun camera(m: JSONObject) = submit(m) {
    // A phone call can take audio focus between the JS request and capture.
    // Reject a new enable while interrupted; never acknowledge it and then
    // try to publish a nonexistent track. An existing track resumes on focus.
    val enable = m.optBoolean("on")
    check(!enable || (visible && !suspended))
    wantCamera = enable
    if (wantCamera && front != m.optBoolean("front", true)) {
      front = !front
      stopCamera()
    }
    updateCamera()
    null
  }

  fun visible(on: Boolean) {
    arrange()
    submit { visible = on; updateCamera() }
  }

  private fun updateCamera() {
    if (!wantCamera || !visible || suspended) return stopCamera()
    if (capture != null) return
    val ctx = App.appContext
    val devices: CameraEnumerator = if (Camera2Enumerator.isSupported(ctx)) Camera2Enumerator(ctx) else Camera1Enumerator(true)
    val name = devices.deviceNames.firstOrNull { devices.isFrontFacing(it) == front } ?: devices.deviceNames.first()
    val selfie = devices.isFrontFacing(name)
    ui.post { if (!disposed) { mirror = selfie; arrange() } }
    if (camera == null) {
      texture = SurfaceTextureHelper.create("Stella camera", egl.eglBaseContext)
      videoSource = factory.createVideoSource(false).also { it.adaptOutputFormat(640, 360, 24) }
      camera = factory.createVideoTrack("camera", videoSource)
      sinks["self"]?.let { camera?.addSink(it) }
    }
    val ready = CompletableFuture<Boolean>()
    val capturer = devices.createCapturer(name, object : CameraVideoCapturer.CameraEventsHandler {
      override fun onCameraOpening(name: String) {}
      override fun onCameraClosed() {}
      override fun onFirstFrameAvailable() { ready.complete(true) }
      override fun onCameraError(error: String) { ready.complete(false) }
      override fun onCameraDisconnected() { ready.complete(false) }
      override fun onCameraFreezed(error: String) { ready.complete(false) }
    })
    capture = capturer
    try {
      capturer.initialize(texture, ctx, videoSource!!.capturerObserver)
      capturer.startCapture(640, 360, 24)
      check(ready.get(5, TimeUnit.SECONDS))
      camera?.setEnabled(true)
    } catch (e: Exception) {
      wantCamera = false
      stopCamera()
      throw e
    }
  }

  private fun stopCamera() {
    camera?.setEnabled(false)
    val old = capture ?: return
    capture = null
    old.stopCapture()
    old.dispose()
  }

  // During renegotiation a decoder can keep producing frames but stop forwarding
  // them to its track. Recover only the affected video subscription; never treat
  // a static share, network stall, or backgrounded view as a failed sink.
  private class Progress(val sink: VideoTile, var decoded: Long, var frames: Long, var misses: Int = 0)
  private val progress = mutableMapOf<String, Progress>()
  private val reported = mutableSetOf<String>()
  private var sampling = false

  private fun sample() {
    if (sampling || disposed || sinks.keys.none { it != "self" }) return
    sampling = true
    worker.postDelayed({
      if (disposed) return@postDelayed
      if (!visible || sinks.keys.none { it != "self" }) {
        sampling = false
        progress.clear()
        return@postDelayed
      }
      pc.getStats { report -> worker.post {
        if (disposed) return@post
        sampling = false
        progress.keys.retainAll(sinks.keys)
        for (stat in report.statsMap.values) {
          if (stat.type != "inbound-rtp" || stat.members["kind"] != "video") continue
          val mid = stat.members["mid"] as? String ?: continue
          val decoded = (stat.members["framesDecoded"] as? Number)?.toLong() ?: continue
          val sink = sinks[mid] ?: continue
          val frames = sink.frames
          val last = progress[mid]
          if (last == null || last.sink !== sink) {
            progress[mid] = Progress(sink, decoded, frames)
            continue
          }
          last.misses = if (visible && decoded > last.decoded && frames == last.frames) last.misses + 1 else 0
          last.decoded = decoded
          last.frames = frames
          if (last.misses >= 2 && reported.add(mid)) ui.post {
            if (!disposed && App.onScreen && tiles != null && sink.frames == frames) {
              if (BuildConfig.STELLA_DEV) AppLog.write("info", "rtc refreshing stalled video")
              Rtc.event("stalled").put("peer", peer).put("mid", mid).send()
            }
          }
        }
        sample()
      } }
    }, 1500)
  }

  // A small allowlist, no IP addresses, SDP, labels, session/participant IDs or keys.
  private fun stats() {
    worker.postDelayed({
      if (disposed) return@postDelayed
      pc.getStats { report ->
        val values = JSONArray()
        for (s in report.statsMap.values) {
          if (s.type !in listOf("inbound-rtp", "outbound-rtp", "remote-inbound-rtp", "media-source", "transport")) continue
          val row = JSONObject().put("type", s.type)
          for (key in listOf("kind", "mid", "frameWidth", "frameHeight", "framesPerSecond", "framesDecoded", "framesEncoded", "packetsLost", "bytesReceived", "bytesSent", "roundTripTime", "totalAudioEnergy", "concealedSamples", "totalSamplesReceived", "tlsVersion", "dtlsCipher", "srtpCipher", "dtlsState", "dtlsRole", "keyExchangeGroup")) {
            s.members[key]?.let { row.put(key, it) }
          }
          values.put(row)
        }
        android.util.Log.i("StellaRTC", values.toString())
      }
      stats()
    }, 5000)
  }
}