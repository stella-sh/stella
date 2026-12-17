package com.stella.rune

import android.app.PendingIntent
import android.content.Intent
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Every `<audio>` element on the phone plays here, driven straight from the JS (js/audio-host.ts:
 * `{cmd:"playback", op, n, …}`, no frame needed), so Music, the media tab, chat's voice tiles and a View's audio all
 * behave alike, as ios/StellaRune/Playback.swift does on the iPhone:
 *
 * - they keep playing with the app in the background or the screen off: [PlaybackService], a
 *   MediaSessionService that Media3 runs in the foreground (type `mediaPlayback`) while a clip plays,
 *   with its media notification;
 * - the notification, the lock screen, headphones, a watch or the car show the clip (`nowPlaying`
 *   prop: title, artist, album, artwork; else the file's name) and play, pause, seek and skip it —
 *   ±15 s, or next/previous when the UI wired them (`playback.actions`);
 * - audio focus: a call or another app's sound pauses it (and a short one gives it back), unplugged
 *   headphones pause it ([ExoPlayer]'s own handling); dictation and live voice pause it first.
 *
 * One clip plays at a time except Music's two decks during a handoff. The JS hears
 * `phone.media` events: `state` (when it changes and every
 * half second while it plays), `ended`, `next`, `previous`, and `play` / `pause` when something
 * outside the app changed it. Main thread throughout.
 */
// The session player (a ForwardingPlayer) uses Media3 APIs marked unstable; this pins Media3's version.
@OptIn(UnstableApi::class)
object Playback {
  private var deckSerial = 0L
  private class Item(var n: Int, var target: String?, val src: String, val player: ExoPlayer, val musicDeck: Boolean) {
    val order = if (musicDeck) ++deckSerial else 0L
    var looping = false
    var now: JSONObject? = null
    var released = false
    /** Counts releases, so a release's delayed stop doesn't act on a later one (or an adoption). */
    var releaseGen = 0
    /** As the page's `!paused`: asked to play, and not held back by a call or another app's sound. */
    val playing get() = player.playWhenReady && player.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE &&
      player.playbackState != Player.STATE_ENDED && player.playbackState != Player.STATE_IDLE
  }

  private val items = HashMap<Int, Item>()
  private var current: Item? = null
  private val actions = HashMap<String, Pair<Boolean, Boolean>>()
  private val main = Handler(Looper.getMainLooper())
  private const val RELEASE_GRACE_MS = 1500L
  private const val SKIP_MS = 15_000L
  private val tick = object : Runnable {
    override fun run() {
      var any = false
      for (item in items.values) if (item.player.isPlaying) { any = true; report(item) }
      if (any) main.postDelayed(this, 500)
    }
  }

  // One focus request for Music, not one per ExoPlayer: starting the second player must
  // not take focus from the first. All other clips use Media3's own focus handling.
  private val manager by lazy { App.appContext.getSystemService(AudioManager::class.java)!! }
  private var musicFocus: AudioFocusRequest? = null
  private var resumeMusic: Item? = null

  private fun takeMusicFocus(): Boolean {
    if (musicFocus != null) return resumeMusic == null
    val attrs = android.media.AudioAttributes.Builder()
      .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
      .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC).build()
    lateinit var request: AudioFocusRequest
    request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
      .setAudioAttributes(attrs)
      .setWillPauseWhenDucked(true)
      .setOnAudioFocusChangeListener({ change ->
        if (musicFocus === request) musicFocusChanged(change)
      }, main).build()
    if (manager.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
    musicFocus = request
    return true
  }

  private fun musicFocusChanged(change: Int) {
    when (change) {
      AudioManager.AUDIOFOCUS_GAIN -> {
        val item = resumeMusic ?: return
        resumeMusic = null
        if (item === current && !item.released && !blocked()) {
          // The shared player resumes the pair in order; only this deck owns the controls.
          play(item)
          if (item.player.playWhenReady) event("play", item)
        } else releaseMusicIfIdle()
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        if (resumeMusic == null) resumeMusic = current?.takeIf { it.musicDeck && it.player.playWhenReady }
        pauseMusic()
      }
      AudioManager.AUDIOFOCUS_LOSS -> {
        resumeMusic = null
        pauseMusic()
      }
    }
  }

  private fun pauseMusic() {
    for (item in items.values) if (item.musicDeck && item.player.playWhenReady) {
      item.player.pause()
      event("pause", item)
    }
    releaseMusicIfIdle()
  }

  private fun releaseMusicIfIdle() {
    val request = musicFocus ?: return
    if (resumeMusic != null || items.values.any { it.musicDeck && it.playing }) return
    musicFocus = null
    manager.abandonAudioFocusRequest(request)
  }

  /** The service's session, while it runs. */
  internal var session: MediaSession? = null

  /**
   * A video with sound that holds the session (Videos.kt): the shade and lock screen show it until a
   * sound plays here or the video lets its player go.
   */
  private var video: Player? = null

  /** A video with sound started playing: it takes the media controls. */
  fun videoStarted(player: Player) {
    video = player
    attachSession()
  }

  /** The video let its player go: the controls go back to the current sound, if any. */
  fun videoGone(player: Player) {
    if (video !== player) return
    video = null
    attachSession()
  }

  fun handle(m: JSONObject): Boolean {
    when (m.optString("cmd")) {
      "playback.actions" -> {
        val target = if (m.isNull("target")) null else m.optString("target")
        if (target != null) {
          val next = m.optBoolean("next")
          val previous = m.optBoolean("previous")
          if (next || previous) actions[target] = next to previous else actions.remove(target)
          if (current?.target == target) attachSession()
        }
      }
      "playback" -> command(m)
      else -> return false
    }
    return true
  }

  /** Dictation or a live call is starting: sound and video pause. */
  fun pauseAll() {
    pauseAudio()
    Videos.pauseAll()
  }

  /** A video with sound is starting (Videos.kt): every clip here pauses. */
  fun pauseAudio() {
    resumeMusic = null
    for (item in items.values) if (item.player.playWhenReady) {
      item.player.pause()
      event("pause", item)
    }
    releaseMusicIfIdle()
  }

  /** Messages from the JS (js/audio-host.ts: `{cmd:"playback", op, n, …}`). */
  private fun command(m: JSONObject) {
    val op = m.optString("op")
    if (op == "reset") {
      for (item in items.values.toList()) stop(item)
      return
    }
    val n = m.optInt("n", -1)
    if (n < 0) return
    when (op) {
      "load" -> load(n, m)
      "update" -> items[n]?.let { apply(it, m) }
      "play" -> items[n]?.let { play(it) }
      "pause" -> items[n]?.let { it.player.pause(); report(it) }
      "seek" -> items[n]?.let { it.player.seekTo((m.optDouble("time", 0.0) * 1000).toLong().coerceAtLeast(0)); report(it) }
      "release" -> {
        val item = items[n] ?: return
        if (item.released) return
        // The Music UI retires a deck explicitly. Never let it linger or adopt it on replay.
        if (item.musicDeck) { stop(item); return }
        item.released = true
        val gen = ++item.releaseGen
        main.postDelayed({ if (item.released && item.releaseGen == gen) stop(item) }, RELEASE_GRACE_MS)
      }
    }
  }

  private fun load(n: Int, m: JSONObject) {
    val src = m.optString("src").ifEmpty { return }
    items[n]?.let { stop(it) }
    val musicDeck = m.optBoolean("musicDeck")
    // The same clip's element came back (a remount): it keeps its player, and keeps playing.
    if (!musicDeck) items.values.firstOrNull { it.released && it.src == src }?.let { kept ->
      items.remove(kept.n)
      kept.n = n
      kept.released = false
      kept.releaseGen++
      items[n] = kept
      apply(kept, m)
      report(kept)
      return
    }
    val ctx = App.appContext
    val player = ExoPlayer.Builder(ctx)
      .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), !musicDeck)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .setSeekBackIncrementMs(SKIP_MS)
      .setSeekForwardIncrementMs(SKIP_MS)
      .build()
    val item = Item(n, null, src, player, musicDeck)
    items[n] = item
    item.target = if (m.isNull("target")) null else m.optString("target").ifEmpty { null }
    item.now = m.optJSONObject("now")
    player.setMediaItem(mediaItem(item))
    player.prepare()
    apply(item, m)
    player.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        report(item)
        if (isPlaying) {
          main.removeCallbacks(tick)
          main.post(tick)
        }
      }
      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        report(item)
        if (musicDeck && !playWhenReady) releaseMusicIfIdle()
        // Paused or resumed by something outside the app: the UI follows.
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE) {
          event(if (playWhenReady) "play" else "pause", item)
        }
      }
      override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
        report(item)
        if (item.player.playWhenReady) event(if (playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE) "play" else "pause", item)
      }
      override fun onPlaybackStateChanged(state: Int) {
        if (musicDeck && (state == Player.STATE_ENDED || state == Player.STATE_IDLE)) releaseMusicIfIdle()
        if (state == Player.STATE_ENDED && item.player.repeatMode == Player.REPEAT_MODE_OFF) {
          report(item, ended = true)
          event("ended", item)
          return
        }
        report(item)
      }
      override fun onPlayerError(error: PlaybackException) = report(item)
    })
    if (m.optBoolean("autoplay")) play(item)
    report(item)
  }

  private fun mediaItem(item: Item): MediaItem {
    val now = item.now
    val title = now?.optString("title")?.ifEmpty { null } ?: nameOf(item.src)
    val meta = MediaMetadata.Builder()
      .setTitle(title)
      .setArtist(now?.optString("artist")?.ifEmpty { null } ?: "Stella")
      .setAlbumTitle(now?.optString("album")?.ifEmpty { null })
      .setArtworkUri(now?.optString("artwork")?.ifEmpty { null }?.let(::uriOf))
      .build()
    return MediaItem.Builder().setUri(uriOf(item.src)).setMediaMetadata(meta).build()
  }

  private fun apply(item: Item, m: JSONObject) {
    val target = if (m.isNull("target")) null else m.optString("target").ifEmpty { null }
    val retarget = target != item.target
    item.target = target
    val p = item.player
    p.volume = if (m.optBoolean("muted")) 0f else m.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f)
    item.looping = m.optBoolean("loop")
    p.repeatMode = if (item.looping) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    val now = m.optJSONObject("now")
    if (now?.toString() != item.now?.toString()) {
      item.now = now
      if (p.mediaItemCount > 0) p.replaceMediaItem(0, mediaItem(item))
    }
    if (retarget && current === item) attachSession()
  }

  /** A recording or a live call owns the audio: a clip never plays over it. */
  internal fun blocked() = Mic.isRecording || VoicePeer.isActive || Rtc.active

  private fun play(item: Item) {
    if (blocked()) {
      item.player.pause()
      report(item)
      // Its page hears it was held back, as when a call pauses it mid-play.
      event("pause", item)
      return
    }
    if (!item.musicDeck) resumeMusic = null
    for (other in items.values) if (other !== item && other.player.playWhenReady) {
      if (item.musicDeck && other.musicDeck && (item === current || other === current)) continue
      other.player.pause()
      event("pause", other)
    }
    Videos.pauseAudible()
    if (item.musicDeck) {
      if (!takeMusicFocus()) {
        report(item)
        event("pause", item)
        return
      }
    } else releaseMusicIfIdle()
    // The session comes back from a video to this sound.
    video = null
    val p = item.player
    if (p.playbackState == Player.STATE_ENDED) p.seekTo(0)
    if (p.playbackState == Player.STATE_IDLE) p.prepare()
    // Resuming the outgoing deck must not pull the controls back from its successor.
    if (!item.musicDeck || item.order > (current?.order ?: 0L)) current = item
    attachSession()
    p.play()
    report(item)
  }

  private fun stop(item: Item) {
    item.released = true
    if (items[item.n] === item) items.remove(item.n)
    if (item.musicDeck) {
      item.player.pause()
      if (resumeMusic === item) resumeMusic = null
      releaseMusicIfIdle()
    }
    if (current === item) current = null
    // The session moves to another clip (or the service is let go) before this player is released.
    attachSession()
    main.post { item.player.release() }
  }

  /** The service's session follows the current clip; with none left the service goes. */
  private fun attachSession() {
    video?.let { v ->
      if (session?.player !== v) PlaybackService.show(v)
      return
    }
    val item = current ?: items.values.firstOrNull { !it.released && it.playing }
      ?: items.values.firstOrNull { !it.released && !it.musicDeck }
    current = item
    if (item == null) {
      // Not at once: a clip often replaces another in the same moment (the next song).
      main.post { if (current == null && video == null) PlaybackService.stop() }
      return
    }
    val wired = item.target?.let { actions[it] }
    val now = session?.player as? SessionPlayer
    if (now != null && now.wrappedPlayer === item.player && now.wired == wired) return
    PlaybackService.show(SessionPlayer(item.player, wired))
  }

  /**
   * The current clip as the session shows it: next/previous go to the UI when it wired them
   * (`phone.media` next/previous); otherwise the system shows ±15 s.
   */
  internal class SessionPlayer(player: ExoPlayer, val wired: Pair<Boolean, Boolean>?) : ForwardingPlayer(player) {
    val tracks get() = wired != null
    override fun getAvailableCommands(): Player.Commands {
      val base = super.getAvailableCommands().buildUpon()
        .removeAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
      if (wired?.first == true) base.addAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
      if (wired?.second == true) base.addAll(Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
      return base.build()
    }
    override fun isCommandAvailable(command: Int) = availableCommands.contains(command)
    private fun item() = Playback.items.values.firstOrNull { it.player === wrappedPlayer }
    // The notification, lock screen, headphones, a watch or a car.
    override fun play() {
      val item = item() ?: return super.play()
      Playback.play(item)
      if (item.player.playWhenReady) Playback.event("play", item)
    }
    override fun pause() {
      if (item()?.musicDeck == true) {
        resumeMusic = null
        pauseMusic()
        return
      }
      super.pause()
      item()?.let { Playback.event("pause", it) }
    }
    override fun setPlayWhenReady(playWhenReady: Boolean) {
      if (item()?.musicDeck != true) return super.setPlayWhenReady(playWhenReady)
      if (playWhenReady) play() else pause()
    }
    override fun stop() {
      if (item()?.musicDeck == true) pause()
      super.stop()
    }
    override fun seekToNext() = forward("next")
    override fun seekToNextMediaItem() = forward("next")
    override fun seekToPrevious() = forward("previous")
    override fun seekToPreviousMediaItem() = forward("previous")
    private fun forward(kind: String) {
      val item = item() ?: return
      Playback.event(kind, item)
    }
  }

  private fun report(item: Item, ended: Boolean = false) {
    val p = item.player
    val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 }?.let { it / 1000.0 }
    val time = if (ended && dur != null) dur else p.currentPosition / 1000.0
    val m = JSONObject()
      .put("t", "phone.media")
      .put("kind", "state")
      .put("n", item.n)
      .put("target", item.target ?: JSONObject.NULL)
      .put("time", time)
      .put("duration", dur ?: JSONObject.NULL)
      .put("playing", !ended && item.playing)
      .put("advancing", !ended && p.isPlaying)
      .put("buffered", JSONArray().put(JSONArray().put(0).put(p.bufferedPosition / 1000.0)))
      .put("error", p.playerError?.let { "This audio can't be played (${it.errorCodeName})." } ?: JSONObject.NULL)
    App.js?.deliver(m.toString())
  }

  /** `ended`, `next`, `previous`, or `play` / `pause` that came from outside the app. */
  private fun event(kind: String, item: Item) {
    App.js?.deliver(JSONObject().put("t", "phone.media").put("kind", kind).put("n", item.n).put("target", item.target ?: JSONObject.NULL).toString())
  }

  private fun uriOf(src: String): Uri =
    if (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("file://") || src.startsWith("content://")) Uri.parse(src) else Uri.fromFile(File(src))

  private fun nameOf(src: String): String {
    val last = Uri.decode(uriOf(src).lastPathSegment ?: src)
    return last.substringBeforeLast('.').ifEmpty { "Audio" }
  }
}

/**
 * Keeps [Playback]'s clips (and the playing video with sound, [Videos]) going while Stella isn't on screen: Media3 runs it in the foreground
 * (type `mediaPlayback`, the media notification) while a clip plays, and lets it drop back when it
 * pauses, so Android may end it after a long pause as it does other players. It stays up across a
 * change of clip (the next song) and goes only when no clip is left.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {
  companion object {
    private var pending: Player? = null
    private var running: PlaybackService? = null

    fun show(player: Player) {
      running?.let { it.attach(player); return }
      pending = player
      try {
        App.appContext.startService(Intent(App.appContext, PlaybackService::class.java))
      } catch (t: Throwable) {
        // Android refuses to start a service from the background: the clip plays only while the
        // app is in front (it gets its session the next time one starts from the app).
        pending = null
        AppLog.write("warn", "[playback] couldn't start the media service: ${t.message}")
      }
    }

    fun stop() {
      pending = null
      val s = running ?: return
      running = null
      s.session?.let { s.removeSession(it); it.release() }
      s.session = null
      Playback.session = null
      s.stopSelf()
    }

    /** ±15 s in the notification's side slots unless next/previous are the clip's. */
    fun buttons(session: MediaSession, tracks: Boolean) {
      session.setMediaButtonPreferences(
        if (tracks) emptyList() else listOf(
          CommandButton.Builder(CommandButton.ICON_SKIP_BACK_15).setPlayerCommand(Player.COMMAND_SEEK_BACK).setDisplayName("Back 15 seconds").setSlots(CommandButton.SLOT_BACK).build(),
          CommandButton.Builder(CommandButton.ICON_SKIP_FORWARD_15).setPlayerCommand(Player.COMMAND_SEEK_FORWARD).setDisplayName("Forward 15 seconds").setSlots(CommandButton.SLOT_FORWARD).build(),
        ),
      )
    }
  }

  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    setMediaNotificationProvider(DefaultMediaNotificationProvider.Builder(this).build().apply { setSmallIcon(R.drawable.ic_stat_stella) })
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // A start after `stop()` that reached this same instance before it was destroyed counts too.
    running = this
    pending?.let { attach(it) }
    pending = null
    return super.onStartCommand(intent, flags, startId)
  }

  private fun attach(player: Player) {
    val s = session
    if (s != null) {
      s.player = player
    } else {
      val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      val made = MediaSession.Builder(this, player).setSessionActivity(open).build()
      session = made
      Playback.session = made
      addSession(made)
    }
    buttons(session!!, (player as? Playback.SessionPlayer)?.tracks == true)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  override fun onDestroy() {
    session?.release()
    session = null
    if (running === this) {
      running = null
      Playback.session = null
    }
    super.onDestroy()
  }
}