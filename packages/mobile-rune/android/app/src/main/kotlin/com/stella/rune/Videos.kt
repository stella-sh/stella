package com.stella.rune

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Bitmap.CompressFormat
import android.graphics.ImageFormat
import android.media.Image
import android.media.ImageReader
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.SurfaceView
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.VideoSize
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.video.MediaCodecVideoRenderer
import androidx.media3.exoplayer.video.VideoRendererEventListener
import java.io.File
import java.nio.ByteBuffer
import java.util.ArrayDeque
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

/**
 * Every `<video>` element on Android plays here: Rune's media engine has no Android player, so the
 * JS drives this one as it drives [Playback] for `<audio>` (js/audio-host.ts: `{cmd:"video", op, n, …}`)
 * and hears the same `phone.media` events back. The picture goes to the engine, which draws it in
 * the element's box like any other (engine/src/mobile/video.rs), so it rides the viewer's paging,
 * swipe-down and springs and sits under the controls the UI paints over it:
 *
 * - each clip is an [ExoPlayer] decoding into an [ImageReader]; every picture is handed to the engine
 *   (`Engine.nativeVideoFrame`, on the frame thread) when it is due, as the display would show it;
 * - until a clip first plays or seeks, no decoder is held: its first frame, read once off the main
 *   thread, stands in (`Engine.nativeVideoStill`), with the clip's length. At most [MAX_PLAYERS]
 *   decoders are open at once; an older idle one is let go and its last picture stays on screen;
 * - sound: audio focus like [Playback]'s, so a call or another app's sound pauses it and unplugged
 *   headphones pause it; one clip plays at a time across sound and video, and a recording or a live
 *   call keeps it from playing. A muted clip never takes audio focus.
 * - the clip with sound that plays (the [front] one) goes on with the app in the background: its
 *   decoder stops drawing for the engine and keeps the sound, the system's media controls (shade, lock
 *   screen, headphones) show and drive it through [Playback]'s session service, and Picture in
 *   Picture ([Pip]) shows its pictures in a window of their own over the other apps. Every other
 *   video pauses and lets its decoder go when the app leaves the screen (the picture stays).
 *
 * Main thread throughout, but for the frame thread ([frames]) and the first-frame reads ([probes]).
 */
// Media3's video size, renderer and session-player hooks are marked unstable; this pins Media3's version.
@OptIn(UnstableApi::class)
object Videos {
  private class Item(n: Int, val src: String) {
    /** This player, to the engine: a node shows only the pictures of the player that last claimed it. */
    val id = ++lastId
    /** The node the picture goes to; read on the frame thread. */
    @Volatile var node = n
    var target: String? = null
    var player: ExoPlayer? = null
    var reader: ImageReader? = null
    var looping = false
    var muted = false
    /** What the system's media controls show for it (the element's `nowPlaying`), if the UI said. */
    var now: JSONObject? = null
    /** Its first frame as a small JPEG, the media controls' artwork. */
    var artwork: ByteArray? = null
    /** Where the decoder draws: the engine's reader, Picture in Picture's own surface, or nowhere (sound only). */
    var output = Output.ENGINE
    /** The player as the system's media session sees it, while it has one. */
    var session: SessionPlayer? = null
    var volume = 1f
    /** Where a clip with no decoder is. */
    var positionMs = 0L
    var probedDurationMs: Long? = null
    /** The track as the probe or the decoder found it: coded size, rotation (clockwise) and colour. */
    var width = 0
    var height = 0
    @Volatile var rotation = 0
    @Volatile var bt601 = false
    @Volatile var fullRange = false
    var probed = false
    /** The player has told the track's facts (they win over the probe's). */
    var known = false
    var error: String? = null
    /** Its pictures couldn't be read (the reader refused the decoder's output): it doesn't open a decoder again. */
    var unreadable: String? = null
    /** Frame thread: the reader failed; nothing more is read from it until it is let go. */
    @Volatile var broken = false
    var released = false
    var releaseGen = 0
    var resumeOnAdopt = false
    var lastUsed = SystemClock.uptimeMillis()
    /** Pictures come from the decoder now: a late first-frame still mustn't cover them. Frame thread. */
    var decoded = false
    /** Decoded pictures waiting for their time. Frame thread. */
    val pending = ArrayDeque<Image>()
    val drain = Runnable {
      try {
        drain(this)
      } catch (t: Throwable) {
        refuse(this, null, t)
      }
    }
    val playing get() = player?.let { p ->
      p.playWhenReady && p.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE &&
        p.playbackState != Player.STATE_ENDED && p.playbackState != Player.STATE_IDLE
    } ?: false
  }

  enum class Output { ENGINE, PIP, NONE }

  private val items = HashMap<Int, Item>()
  /** The clip with sound that started playing last: the media controls and Picture in Picture follow it. */
  private var front: Item? = null
  /** The clip Picture in Picture shows now (from just before its window opens). */
  private var pip: Item? = null
  /** The UI has heard Picture in Picture started (`phone.media` `pip` active). */
  private var pipShown = false
  private var lastId = 0L
  private val main = Handler(Looper.getMainLooper())
  private val frames: Handler by lazy { Handler(HandlerThread("stella-video-frames").apply { start() }.looper) }
  private val probes = Executors.newSingleThreadExecutor { r -> Thread(r, "stella-video-probe") }
  private const val RELEASE_GRACE_MS = 1500L
  /** Decoders open at once: the clip on screen and the one just left, say. */
  private const val MAX_PLAYERS = 2
  /** Decoded pictures the reader holds: the decoder hands them over up to ~50 ms early. */
  private const val READER_IMAGES = 6
  /** A reader's default size when the clip's isn't known yet (the decoder sets the real one). */
  private const val DEFAULT_W = 1280
  private const val DEFAULT_H = 720
  /** The longest side of a first-frame still, in pixels. */
  private const val STILL_MAX = 1920
  /** The longest side of the media controls' artwork. */
  private const val ARTWORK_MAX = 512
  private const val SKIP_MS = 15_000L
  private val tick = object : Runnable {
    override fun run() {
      var any = false
      for (item in items.values) if (item.player?.isPlaying == true) { any = true; report(item) }
      if (any) main.postDelayed(this, 500)
    }
  }

  fun handle(m: JSONObject): Boolean {
    if (m.optString("cmd") != "video") return false
    val op = m.optString("op")
    if (op == "reset") {
      for (item in items.values.toList()) stop(item)
      return true
    }
    val n = m.optInt("n", -1)
    if (n < 0) return true
    when (op) {
      "load" -> load(n, m)
      "update" -> items[n]?.let { apply(it, m) }
      "play" -> items[n]?.let { play(it) }
      "pause" -> items[n]?.let { pause(it); report(it) }
      "seek" -> items[n]?.let { seek(it, (m.optDouble("time", 0.0) * 1000).toLong().coerceAtLeast(0)) }
      "release" -> items[n]?.let { release(it) }
    }
    return true
  }

  /** Dictation or a live call is starting (or the app left the screen): every video pauses. */
  fun pauseAll() = pauseWhere { true }

  /** A sound is starting (Playback.kt): every video with sound pauses; a muted one plays on. */
  fun pauseAudible() = pauseWhere { !it.muted }

  private fun pauseWhere(which: (Item) -> Boolean) {
    for (item in items.values) if (item.player?.playWhenReady == true && which(item)) {
      pause(item)
      event("pause", item)
    }
  }

  /**
   * The app left the screen. The front clip plays on (sound only, its controls in the shade), or
   * keeps its paused decoder while it holds the media controls; every other video pauses and lets
   * its decoder go. Their pictures stay.
   */
  fun appLeft() {
    val keep = front?.takeIf { it.player != null && !it.released && (it.playing || it.session != null) }
    pauseWhere { it !== keep }
    for (item in items.values) {
      if (item === keep) {
        // Picture in Picture keeps its own surface until it closes.
        if (item.output == Output.ENGINE) output(item, Output.NONE)
      } else {
        park(item)
      }
    }
  }

  /**
   * The app is on screen again (or its activity is new): every clip but the one Picture in Picture
   * shows draws for the engine again, whatever it drew into before (nothing, or a window gone with its activity).
   */
  fun appReturned() {
    for (item in items.values) if (item.output != Output.ENGINE && item !== pip) output(item, Output.ENGINE)
  }

  /** What Picture in Picture would show now: the front clip's displayed size and whether it plays. */
  class Front(val width: Int, val height: Int, val playing: Boolean)

  fun front(): Front? {
    val item = pip ?: front ?: return null
    if (item.released || (item.player == null && item !== pip)) return null
    val turned = item.rotation == 90 || item.rotation == 270
    val par = item.player?.videoSize?.pixelWidthHeightRatio?.takeIf { it > 0f } ?: 1f
    val w = ((if (turned) item.height else item.width) * par).toInt()
    val h = if (turned) item.width else item.height
    return Front(w, h, item.playing)
  }

  /**
   * Picture in Picture is starting: the front clip's decoder draws into its surface. False when nothing
   * plays. `again`: a recreated activity is already in the window, which goes on with the front clip
   * playing or paused.
   */
  fun enterPip(view: SurfaceView, again: Boolean = false): Boolean {
    val item = pip ?: front?.takeIf { it.player != null && !it.released && (again || it.playing) } ?: return false
    pip = item
    output(item, Output.PIP, view)
    return true
  }

  /** The window is in Picture in Picture now: the UI hears which clip it shows. */
  fun pipShown() {
    val item = pip ?: return
    if (pipShown) return
    pipShown = true
    pipEvent(item, true)
  }

  enum class PipEnd { RESTORE, DISMISS, LEAVE, GONE }

  /**
   * Picture in Picture ended: back to the app (`restore`: the UI opens the clip's viewer where it
   * is), the window was dismissed (the clip pauses), it never became a window (it plays on, sound
   * only), or its activity was destroyed (`GONE`: its surface is let go and it plays on, sound only,
   * until an activity shows it). Its decoder draws for the engine again once the app is on screen.
   */
  fun exitPip(how: PipEnd) {
    val item = pip ?: return
    pip = null
    if (how == PipEnd.DISMISS) {
      pause(item)
      report(item)
    }
    if (item.player != null) output(item, if (how == PipEnd.RESTORE || App.onScreen) Output.ENGINE else Output.NONE)
    if (pipShown) {
      pipShown = false
      pipEvent(item, false)
    }
    if (how == PipEnd.RESTORE) App.js?.deliver(JSONObject().put("t", "phone.media").put("kind", "restore").put("n", item.node).put("target", item.target ?: JSONObject.NULL).toString())
    Pip.changed()
  }

  /** Picture in Picture's play / pause button. */
  fun togglePip() {
    val item = pip ?: return
    if (item.player?.playWhenReady == true) {
      pause(item)
      event("pause", item)
      report(item)
    } else {
      play(item)
      event("play", item)
    }
  }

  private fun pipEvent(item: Item, active: Boolean) {
    App.js?.deliver(JSONObject().put("t", "phone.media").put("kind", "pip").put("n", item.node).put("target", item.target ?: JSONObject.NULL).put("active", active).toString())
  }

  /**
   * Moves the clip's decoder to another output, same decoder, same place: the engine's reader (a new
   * one, and a paused clip draws its frame again), Picture in Picture's surface, or none (sound only).
   */
  private fun output(item: Item, to: Output, view: SurfaceView? = null) {
    val p = item.player
    val from = item.output
    item.output = to
    if (p == null) return
    if (to == Output.ENGINE && item.reader != null && from == Output.ENGINE) return
    if (to != Output.NONE) {
      // The decoder opened afresh for the new output ([Renderers]) reads on from where the old one
      // stopped, which is ahead of the picture shown and past a key frame: a seek to where the clip
      // is first takes the stream back to the key frame before it, so the new decoder's first picture
      // is the one at this moment, playing or paused.
      reshow(p)
    }
    when (to) {
      Output.ENGINE -> {
        dropReader(item)
        attachReader(item, p)
      }
      Output.PIP -> {
        if (view != null) p.setVideoSurfaceView(view) else p.clearVideoSurface()
        dropReader(item)
      }
      Output.NONE -> {
        p.clearVideoSurface()
        dropReader(item)
      }
    }
  }

  private fun load(n: Int, m: JSONObject) {
    val src = m.optString("src").ifEmpty { return }
    items[n]?.let { stop(it) }
    // The same clip's element came back (moved into a full-screen layer, a remount): it keeps its
    // player and its place, and plays on if it was playing.
    items.values.firstOrNull { it.released && it.src == src }?.let { kept ->
      items.remove(kept.node)
      val old = kept.node
      Engine.nativeVideoClaim(n, kept.id)
      kept.node = n
      kept.released = false
      kept.releaseGen++
      items[n] = kept
      Engine.nativeVideoClear(old, kept.id)
      apply(kept, m)
      // The new node has no picture yet: a paused clip shows its frame again.
      val p = kept.player
      if (p != null) reshow(p) else probe(kept)
      if (kept.resumeOnAdopt) play(kept)
      kept.resumeOnAdopt = false
      report(kept)
      return
    }
    val item = Item(n, src)
    // The node's surface stays the element's; from now on it takes this player's pictures only (a
    // `src` change on the same node: the old player's late frames and clear go nowhere).
    Engine.nativeVideoClaim(n, item.id)
    items[n] = item
    apply(item, m)
    probe(item)
    if (m.optBoolean("autoplay")) play(item)
    report(item)
  }

  private fun apply(item: Item, m: JSONObject) {
    item.target = if (m.isNull("target")) null else m.optString("target").ifEmpty { null }
    val muted = m.optBoolean("muted")
    val unmuted = item.muted && !muted
    item.muted = muted
    item.volume = m.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f)
    item.looping = m.optBoolean("loop")
    val now = m.optJSONObject("now")
    if (now?.toString() != item.now?.toString()) {
      item.now = now
      item.player?.let { p -> if (p.mediaItemCount > 0) p.replaceMediaItem(0, mediaItem(item)) }
    }
    item.player?.let { p ->
      p.volume = if (item.muted) 0f else item.volume
      p.repeatMode = if (item.looping) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
      p.setAudioAttributes(attributes, !item.muted)
      // Sound on while it plays: other sound stops, as when it starts with sound.
      if (unmuted && p.playWhenReady) {
        pauseWhere { it !== item && !it.muted }
        Playback.pauseAudio()
      }
    }
  }

  private val attributes = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()

  private fun play(item: Item) {
    item.unreadable?.let {
      item.error = it
      report(item)
      return
    }
    if (Playback.blocked()) {
      pause(item)
      report(item)
      return
    }
    // One clip with sound at a time: a muted one (a decorative loop) neither stops nor is stopped.
    if (!item.muted) {
      pauseWhere { it !== item && !it.muted }
      Playback.pauseAudio()
    }
    val p = player(item) ?: return
    if (p.playbackState == Player.STATE_ENDED) p.seekTo(0)
    if (p.playbackState == Player.STATE_IDLE) p.prepare()
    item.error = null
    p.play()
    // A clip with sound takes the media controls (and Picture in Picture) from whatever had them.
    if (!item.muted) {
      if (front !== item) front?.let { drop(it) }
      front = item
      val s = item.session ?: SessionPlayer(p, item).also { item.session = it }
      Playback.videoStarted(s)
    }
    report(item)
  }

  private fun pause(item: Item) {
    item.player?.let { it.pause(); item.positionMs = it.currentPosition }
  }

  private fun seek(item: Item, ms: Long) {
    item.positionMs = ms
    // A decoder shows the picture there, also while paused (scrubbing a clip that never played).
    player(item)?.seekTo(ms)
    report(item)
  }

  private fun release(item: Item) {
    if (item.released) return
    item.released = true
    item.resumeOnAdopt = item.player?.playWhenReady == true
    pause(item)
    val gen = ++item.releaseGen
    main.postDelayed({ if (item.released && item.releaseGen == gen) stop(item) }, RELEASE_GRACE_MS)
  }

  private fun stop(item: Item) {
    item.released = true
    // A pending release timer (or an adoption) no longer applies to it.
    item.releaseGen++
    if (items[item.node] === item) items.remove(item.node)
    park(item)
    if (front === item) front = null
    Pip.changed()
    val node = item.node
    val id = item.id
    frames.post { Engine.nativeVideoClear(node, id) }
  }

  /**
   * The clip's decoder, opened at its place. Never more than [MAX_PLAYERS]: the oldest idle one is let
   * go first; with every one playing (muted loops in a View, say), the one started longest ago pauses
   * and is let go, its last picture staying.
   */
  private fun player(item: Item): ExoPlayer? {
    item.lastUsed = SystemClock.uptimeMillis()
    item.player?.let { return it }
    if (item.unreadable != null) return null
    while (true) {
      val open = items.values.filter { it.player != null && it !== item }
      if (open.size < MAX_PLAYERS) break
      val victim = open.filter { it.player?.playWhenReady != true }.minByOrNull { it.lastUsed } ?: open.minBy { it.lastUsed }
      if (victim.player?.playWhenReady == true) {
        pause(victim)
        event("pause", victim)
      }
      park(victim)
      report(victim)
    }
    val p = ExoPlayer.Builder(App.appContext, Renderers(App.appContext))
      .setAudioAttributes(attributes, !item.muted)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .setSeekBackIncrementMs(SKIP_MS)
      .setSeekForwardIncrementMs(SKIP_MS)
      .build()
    item.player = p
    item.output = Output.ENGINE
    p.volume = if (item.muted) 0f else item.volume
    p.repeatMode = if (item.looping) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    p.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        report(item)
        if (isPlaying) {
          main.removeCallbacks(tick)
          main.post(tick)
        }
      }
      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        report(item)
        // Paused or resumed by something outside the app (a call, headphones unplugged): the UI follows.
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) {
          event(if (playWhenReady) "play" else "pause", item)
        }
      }
      override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
        report(item)
        if (p.playWhenReady) event(if (playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE) "play" else "pause", item)
      }
      override fun onPlaybackStateChanged(state: Int) {
        if (state == Player.STATE_ENDED && p.repeatMode == Player.REPEAT_MODE_OFF) {
          report(item, ended = true)
          event("ended", item)
          return
        }
        report(item)
      }
      override fun onTracksChanged(tracks: Tracks) {
        // The track as the player chose it, before its first picture: its rotation and colour, when
        // the probe is late or can't read the clip (the decoder's own facts follow with its size).
        if (p.videoFormat != null) return
        val group = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_VIDEO && it.isSelected } ?: return
        val f = (0 until group.length).firstOrNull { group.isTrackSelected(it) }?.let { group.getTrackFormat(it) } ?: return
        track(item, f.width, f.height, f.rotationDegrees, f.colorInfo?.colorSpace, f.colorInfo?.colorRange)
        item.known = true
      }
      override fun onVideoSizeChanged(videoSize: VideoSize) {
        val f = p.videoFormat ?: return
        track(item, f.width, f.height, f.rotationDegrees, f.colorInfo?.colorSpace, f.colorInfo?.colorRange)
        item.known = true
      }
      override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
        // A seek from the media controls or Picture in Picture: the UI's clock follows.
        report(item)
      }
      override fun onPlayerError(error: PlaybackException) {
        item.error = "This video can't be played (${error.errorCodeName})."
        report(item)
      }
    })
    // The decoder's output surface exists before it is set up, always: one set up without a surface
    // (a play before the probe knew the size) and handed one later can write pictures the reader
    // misreads, and Media3 reports no size until it has a surface to draw to.
    attachReader(item, p)
    p.setMediaItem(mediaItem(item), item.positionMs)
    p.prepare()
    return p
  }

  /**
   * The decoder's output: an image reader whose pictures go to the engine when they are due. Its size
   * is only the default: the decoder sets its pictures' own (so an unprobed clip gets a placeholder).
   */
  private fun attachReader(item: Item, p: ExoPlayer) {
    val (w, h) = if (item.width > 0 && item.height > 0) item.width to item.height else DEFAULT_W to DEFAULT_H
    val reader = ImageReader.newInstance(w, h, ImageFormat.YUV_420_888, READER_IMAGES)
    reader.setOnImageAvailableListener({ r ->
      if (item.broken) return@setOnImageAvailableListener
      // Anything thrown here would end the frame thread and the app with it: the reader may refuse
      // the decoder's output (an UnsupportedOperationException on Android 15 for a crop not at the
      // origin or a format it can't map), and then the clip stops for good, saying so.
      try {
        val image = try { r.acquireNextImage() } catch (_: IllegalStateException) { null } ?: return@setOnImageAvailableListener
        item.pending.addLast(image)
        // A full reader stalls the decoder: the oldest waiting picture gives way.
        while (item.pending.size > READER_IMAGES - 2) item.pending.removeFirst().close()
        drain(item)
      } catch (t: Throwable) {
        refuse(item, r, t)
      }
    }, frames)
    item.reader = reader
    p.setVideoSurface(reader.surface)
  }

  /**
   * Frame thread: the clip's pictures can't be read. The reader stops being read at once (not once
   * per frame) and, on main, the clip pauses, lets its decoder go and reports why; it won't open one again.
   */
  private fun refuse(item: Item, reader: ImageReader?, t: Throwable) {
    if (item.broken) return
    item.broken = true
    AppLog.write("warn", "[video] unreadable pictures: ${t.javaClass.simpleName}: ${t.message}")
    try { reader?.setOnImageAvailableListener(null, null) } catch (_: Throwable) {}
    frames.removeCallbacks(item.drain)
    while (item.pending.isNotEmpty()) try { item.pending.removeFirst().close() } catch (_: Throwable) {}
    main.post {
      if (item.unreadable != null) return@post
      item.unreadable = "This video can't be played (its picture format isn't supported on this phone)."
      item.error = item.unreadable
      if (item.player?.playWhenReady == true) event("pause", item)
      pause(item)
      park(item)
      report(item)
    }
  }

  /** Frame thread: shows the newest waiting picture that is due and waits for the next one's time. */
  private fun drain(item: Item) {
    if (item.broken) return
    frames.removeCallbacks(item.drain)
    val now = System.nanoTime()
    var show: Image? = null
    while (true) {
      val next = item.pending.peekFirst() ?: break
      // A picture's timestamp is when the decoder wants it shown (System.nanoTime), except one
      // rendered at once (the first after a seek), which carries its media time instead.
      val due = next.timestamp
      if (due > now + 4_000_000L && due < now + 500_000_000L) break
      show?.close()
      show = item.pending.removeFirst()
    }
    show?.let { image ->
      try {
        push(item, image)
      } catch (t: Throwable) {
        AppLog.write("warn", "[video] frame: ${t.message}")
      }
      image.close()
    }
    item.pending.peekFirst()?.let { frames.postDelayed(item.drain, ((it.timestamp - now) / 1_000_000L - 4).coerceIn(1, 500)) }
  }

  private fun push(item: Item, image: Image) {
    val planes = image.planes
    if (planes.size < 3) return
    val crop = image.cropRect
    item.decoded = true
    Engine.nativeVideoFrame(
      item.node, item.id,
      planes[0].buffer, planes[0].rowStride,
      planes[1].buffer, planes[1].rowStride, planes[1].pixelStride,
      planes[2].buffer, planes[2].rowStride, planes[2].pixelStride,
      crop.left, crop.top, crop.width(), crop.height(),
      item.rotation, item.bt601, item.fullRange,
    )
  }

  /** The track's facts, from the probe or the decoder. */
  private fun track(item: Item, w: Int, h: Int, rotation: Int, space: Int?, range: Int?) {
    if (w > 0 && h > 0) {
      item.width = w
      item.height = h
    }
    item.rotation = rotation
    item.bt601 = when (space) {
      C.COLOR_SPACE_BT601 -> true
      C.COLOR_SPACE_BT709, C.COLOR_SPACE_BT2020 -> false
      // Untagged: what Android's decoders assume (SD as BT.601, larger as BT.709).
      else -> item.width in 1..720 && item.height in 1..576
    }
    item.fullRange = range == C.COLOR_RANGE_FULL
  }

  /**
   * Seeks to where the clip is, so its decoder draws the picture there again. ExoPlayer skips a seek
   * to the millisecond it is at, so this one is a millisecond off (back from the very end).
   */
  private fun reshow(p: ExoPlayer) {
    val at = p.currentPosition
    val end = p.duration.takeIf { it != C.TIME_UNSET && it > 0 }
    p.seekTo(if (end != null && at + 1 >= end) (at - 1).coerceAtLeast(0) else at + 1)
  }

  /** Lets the clip's decoder go, keeping its place; its last picture stays on screen. */
  private fun park(item: Item) {
    val p = item.player ?: return
    item.positionMs = p.currentPosition
    // The media controls let it go before its player does.
    drop(item)
    if (pip === item) {
      // Its window stays (the system's), black: the UI hears it ended.
      pip = null
      if (pipShown) pipEvent(item, false)
      pipShown = false
    }
    item.player = null
    item.output = Output.ENGINE
    p.release()
    dropReader(item, decoded = false)
  }

  /** The clip no longer holds the system's media controls. */
  private fun drop(item: Item) {
    val s = item.session ?: return
    item.session = null
    Playback.videoGone(s)
  }

  /** Closes the clip's reader on the frame thread, with the pictures waiting in it. */
  private fun dropReader(item: Item, decoded: Boolean = true) {
    val reader = item.reader ?: return
    item.reader = null
    try { reader.setOnImageAvailableListener(null, null) } catch (_: Throwable) {}
    frames.post {
      frames.removeCallbacks(item.drain)
      while (item.pending.isNotEmpty()) item.pending.removeFirst().close()
      reader.close()
      if (!decoded) item.decoded = false
      item.broken = false
    }
  }

  private fun mediaItem(item: Item): MediaItem {
    val now = item.now
    val meta = MediaMetadata.Builder()
      .setTitle(now?.optString("title")?.ifEmpty { null } ?: nameOf(item.src))
      .setArtist(now?.optString("artist")?.ifEmpty { null } ?: "Stella")
      .setAlbumTitle(now?.optString("album")?.ifEmpty { null })
      .setMediaType(MediaMetadata.MEDIA_TYPE_VIDEO)
    val art = now?.optString("artwork")?.ifEmpty { null }
    if (art != null) meta.setArtworkUri(uriOf(art)) else item.artwork?.let { meta.setArtworkData(it, MediaMetadata.PICTURE_TYPE_FRONT_COVER) }
    return MediaItem.Builder().setUri(uriOf(item.src)).setMediaMetadata(meta.build()).build()
  }

  private fun nameOf(src: String): String {
    val last = Uri.decode(uriOf(src).lastPathSegment ?: src)
    return last.substringBeforeLast('.').ifEmpty { "Video" }
  }

  /**
   * The front clip as the system's media session shows it (the shade, the lock screen, headphones):
   * play and pause go through here, so the one-at-a-time rules and the UI follow; ±15 s skips.
   */
  private class SessionPlayer(player: ExoPlayer, private val item: Item) : ForwardingPlayer(player) {
    override fun getAvailableCommands(): Player.Commands =
      super.getAvailableCommands().buildUpon()
        .removeAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
        .build()
    override fun isCommandAvailable(command: Int) = availableCommands.contains(command)
    override fun play() {
      if (item.player !== wrappedPlayer) return
      Videos.play(item)
      Videos.event("play", item)
    }
    override fun pause() {
      if (item.player !== wrappedPlayer) return
      Videos.pause(item)
      Videos.event("pause", item)
      Videos.report(item)
    }
  }

  /** Off the main thread: the clip's length, size and rotation, and its first frame as a still. */
  private fun probe(item: Item) {
    val gen = item.releaseGen
    probes.execute {
      val retriever = MediaMetadataRetriever()
      var still: Bitmap? = null
      try {
        val uri = uriOf(item.src)
        when (uri.scheme) {
          "http", "https" -> retriever.setDataSource(item.src, HashMap())
          "content" -> retriever.setDataSource(App.appContext, uri)
          else -> retriever.setDataSource(uri.path ?: item.src)
        }
        val meta = { key: Int -> retriever.extractMetadata(key) }
        val ms = meta(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.takeIf { it > 0 }
        val w = meta(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
        val h = meta(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
        val rotation = meta(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
        if (meta(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) == "yes") {
          still = retriever.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, STILL_MAX, STILL_MAX)
        }
        main.post {
          if (item.releaseGen != gen && item.released) return@post
          item.probedDurationMs = ms
          item.probed = true
          // The player's facts (its chosen track's, its decoder's) win over the probe's.
          if (!item.known) {
            track(item, w, h, rotation, null, null)
          } else if (item.width <= 0 && w > 0 && h > 0) {
            item.width = w
            item.height = h
          }
          report(item)
        }
      } catch (e: Exception) {
        main.post {
          item.probed = true
          report(item)
        }
      } finally {
        retriever.release()
      }
      still?.let { b -> artwork(item, b) }
      val frame = still?.takeIf { it.config == Bitmap.Config.ARGB_8888 } ?: still?.copy(Bitmap.Config.ARGB_8888, false)
      if (frame != null) {
        val bytes = ByteBuffer.allocateDirect(frame.rowBytes * frame.height)
        frame.copyPixelsToBuffer(bytes)
        // The still arrives on the frame thread, after any picture the decoder already gave.
        frames.post {
          if (!item.decoded && !item.released) Engine.nativeVideoStill(item.node, item.id, bytes, frame.width, frame.height, frame.rowBytes)
        }
      }
    }
  }

  /** Probe thread: the first frame, small, as the media controls' artwork. */
  private fun artwork(item: Item, still: Bitmap) {
    val bytes = try {
      val scale = ARTWORK_MAX.toFloat() / maxOf(still.width, still.height)
      val small = if (scale < 1f) Bitmap.createScaledBitmap(still, (still.width * scale).toInt().coerceAtLeast(1), (still.height * scale).toInt().coerceAtLeast(1), true) else still
      java.io.ByteArrayOutputStream().also { small.compress(CompressFormat.JPEG, 85, it) }.toByteArray()
    } catch (_: Throwable) { return }
    main.post {
      if (item.artwork != null) return@post
      item.artwork = bytes
      // Shown at once when it already has the media controls.
      val p = item.player
      if (p != null && item.session != null && item.now?.optString("artwork").isNullOrEmpty() && p.mediaItemCount > 0) p.replaceMediaItem(0, mediaItem(item))
    }
  }

  /**
   * The players' renderers, but for the video decoder's output: a new output (the engine's reader,
   * Picture in Picture's surface) opens the decoder afresh rather than moving its buffers over
   * (`setOutputSurface`). Buffers made for the reader are for the CPU to read, and some decoders
   * keep making them so for a display surface, which then shows nothing (the emulator's does). No
   * output at all (the app in the background, sound only): no decoder, the pictures are skipped.
   */
  private class Renderers(context: Context) : DefaultRenderersFactory(context) {
    override fun buildVideoRenderers(
      context: Context,
      extensionRendererMode: Int,
      mediaCodecSelector: MediaCodecSelector,
      enableDecoderFallback: Boolean,
      eventHandler: Handler,
      eventListener: VideoRendererEventListener,
      allowedVideoJoiningTimeMs: Long,
      out: ArrayList<Renderer>,
    ) {
      val builder = MediaCodecVideoRenderer.Builder(context)
        .setMediaCodecSelector(mediaCodecSelector)
        .setAllowedJoiningTimeMs(allowedVideoJoiningTimeMs)
        .setEnableDecoderFallback(enableDecoderFallback)
        .setEventHandler(eventHandler)
        .setEventListener(eventListener)
        .setMaxDroppedFramesToNotify(MAX_DROPPED_VIDEO_FRAME_COUNT_TO_NOTIFY)
      out.add(object : MediaCodecVideoRenderer(builder) {
        override fun codecNeedsSetOutputSurfaceWorkaround(name: String) = true
        override fun shouldUseDetachedSurface(codecInfo: MediaCodecInfo) = false
      })
    }
  }

  private fun report(item: Item, ended: Boolean = false) {
    Pip.changed()
    val p = item.player
    val dur = (p?.duration?.takeIf { it != C.TIME_UNSET && it > 0 } ?: item.probedDurationMs)?.let { it / 1000.0 }
    val time = if (ended && dur != null) dur else (p?.currentPosition ?: item.positionMs) / 1000.0
    val error = item.error ?: p?.playerError?.let { "This video can't be played (${it.errorCodeName})." }
    val m = JSONObject()
      .put("t", "phone.media")
      .put("kind", "state")
      .put("n", item.node)
      .put("target", item.target ?: JSONObject.NULL)
      .put("time", time)
      .put("duration", dur ?: JSONObject.NULL)
      .put("playing", !ended && item.playing)
      .put("advancing", !ended && p?.isPlaying == true)
      .put("buffered", JSONArray().put(JSONArray().put(0).put((p?.bufferedPosition ?: 0L) / 1000.0)))
      .put("error", error ?: JSONObject.NULL)
    App.js?.deliver(m.toString())
  }

  /** `ended`, or `play` / `pause` that came from outside the app. */
  private fun event(kind: String, item: Item) {
    App.js?.deliver(JSONObject().put("t", "phone.media").put("kind", kind).put("n", item.node).put("target", item.target ?: JSONObject.NULL).toString())
  }

  private fun uriOf(src: String): Uri =
    if (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("file://") || src.startsWith("content://")) Uri.parse(src) else Uri.fromFile(File(src))
}