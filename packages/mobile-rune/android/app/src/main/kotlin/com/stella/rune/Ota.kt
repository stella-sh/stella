package com.stella.rune

import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.bouncycastle.crypto.params.MLDSAParameters
import org.bouncycastle.crypto.params.MLDSAPublicKeyParameters
import org.bouncycastle.crypto.signers.MLDSASigner
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.math.BigInteger
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyFactory
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.Executors
import javax.crypto.KeyGenerator

/**
 * Over-the-air JS updates, as iOS's Ota.swift (read that for the whole story): a newer `app.js`
 * (and its assets) signed by us, built for this binary's exact native side (`ota-base.json`'s
 * ABI), checked byte for byte and staged atomically, runs from the next launch; every launch of
 * it is on trial until its UI is up and has stayed up, and a throw, a failed start or render
 * (`bundle.failed`), no UI within the watchdog window, or a foreground death before then sets it
 * aside for good and starts the baked bundle at once. Where the channel has a hybrid key, a pointer's
 * `p256+mldsa65` signature must verify when present, and after one that does (`OtaRatchet`) a
 * pointer without one is refused, and an OTA bundle runs only while the pointer it came with still verifies as hybrid.
 */
object Ota {
  data class FileEntry(val path: String, val sha256: String, val size: Long)
  /** A bundle to run (null `bundleId`: the baked one). */
  data class Entry(val bundleId: String?, val jsVersion: Long, val files: List<FileEntry>, val commit: String?, val pointer: String?)
  data class Base(val abi: String, val jsVersion: Long, val channel: String)

  /** Keys manifests may be signed with, by channel (scripts/ota.ts `TRUSTED`); development only in dev builds. */
  private val keys: List<Triple<String, String, String>> = buildList {
    add(Triple("prod-2026-12", "production", "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2+EfOoC/rqmFpyuBMhobkgDACr1tGIpdjD5/blWuJE/dLqrm8i1bsZOTW2q000wrMFYIpwcovL/fXGhUh+Yzog=="))
    if (BuildConfig.STELLA_DEV) add(Triple("dev-2026-12", "development", "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMEP76tb7DIUvly/H4sTwT28TN4Rfc423jbt3ZOYt64R7QJCkNO8UvtAtrTx2eeJMYeWIFPuJUKDENTXArzETKA=="))
  }

  /** Hybrid keys by channel (scripts/ota.ts `HYBRID_TRUSTED`): `p256+mldsa65` whose P-256 half is the `keys` entry `classical`. */
  private data class HybridKey(val id: String, val channel: String, val classical: String, val mldsa65: String)
  private val hybridKeys: List<HybridKey> = buildList {
    if (BuildConfig.STELLA_DEV) add(HybridKey("dev-2026-12-pq", "development", "dev-2026-12", "LKBH+lp+kE8MNIaSmyWrj8pxE+JVVLReEmqKiXMipCe5rdqbfmkGuL1SkSsRxP3Eo5cffy0K8zCf7P75P66BpQgWlDKbhfnas74/UjxDTb8TYaiFYYz7uc7PDAeEagvvNXU3vf6h2weUVwPztC3Juq1V0yPIj9iFS9jh5PmAhUY2Z1KGvkQQEP6COzCLrLT1ahVbwWbW6wDfhdSTMV15U/VXrTiuFDyd+Qms+sa4v+mUEHtE1H/O3bVXfj5CyaO/x/+EAaZcWqQnwng8jVrAXW+038+N0f+V6SOgqIG4fJY9UWrVc0Od+XKTaIZ66TU7dfizvcd3UxzNqf35SsOta349HUmVGEl6pRnHjevBnDtkPGHB9prxRSEp7hUcBm00udwBXX90bw5LtRHYA8638bKAxoGWewkBqRwVv9VBB66FIRyb83PY2rMQXjhAB5+AQ/nAcPnOXMkP/x/DwPktEMuneD5kO7ElvEiA+DrrzTI3dR/gI5xoE4R8zp8PvWRTDVUf4z9iFu6gGDKP6t6SSLurD8apCgzn0dADZm4tVm35I/W5mXxBtsxymOkL7DY1a0nMTbJe+bwaBT+WxAN2t+0+jOICondoJO9G8UY1mMAor3c5mbL+SkhIBUzuq5SHBNevJLpTmqSTWCu2bw2c+EGywbA5H/7S2LJYvRUZZmWkie2ljf9MsjeySAqdmepODlqzMrQpz0vmgTmH/5BdeySwgddDyBuZbrzZsUmJKpzfGgbu4tN9zMMwoDZpnKnQULJMIHFtExwOCP3VyxsxiGQEGS6Jwothz7cZX4dBxVzj1Q4LS78Vy5AnI/FR3ZBoBdoN6UGvfhjAGarH4AlqDpgykU+pJmEAQoiMdJ6uqM4J9kQug7VJvbG3iJT/+ORNPfdcsvO/tbpeiMMXt9unqUHAz3czpq+fnSFE0fLM5mSujHjSbCiZiWk57dCDihPpTPih2PMIAaInfsz61i5Tf5T5utNvBaobiy3OJaGrdCEglbcPnldT25W8OT3CCLRWp8QfGLOC4A4PG/w5VSv0ordxjo5WVdmzc0R89Tj0itekfcnZje97VzORk1azYRtYuxEvF8Ia7W763bRRfN8uVZ7j76VoZyT8KU4CvKmoBpYmKFYS1UYJZMHfqatDozN/eeUKrMf+gijYjVh/YVMrBsk4M5p7LsvjLLLbmcWcX0MUDncpbE6H5d1TI1QoyLxflcgFGDcUoXQbly6OHF1Q8LPiOZjSRNVIY/fq4Py4JGl855VwsBH+hqHMN8AJ2rjwO8WH3THe/3aU3Csf/XGhcsyR7zPSTwo8EUd6Y9ngdswXycw7Scr71M1DTQyPxJEvfjVWz1nezLc+27+rUwmTizz+x13tCIKOfbtZObYkY+54OxiF0Ub15oBNoZtuGx4WYo0UtHglc07cnWWSrVGpBRkmGab6wTiAyHp3QeuTVZ3yyY0xjJims6ftLYKiIwW3KHOg02XzE0MInw2IiSbzDi62ns2RX0/nkVEMndgvpV/4vX8NDcqTt0+10xHJ7+OwT2jOmMJ7EauYqYXLjWcQqDTDd9Ue2e5l2WRqDS5Nag9FpFa5fcClNWrrVopU9BaeXbX6i3nNNqbr0eihsSEWC6ucK0VxIT0S0dcN5jxD+FyJ2e9+zP4edf+91G2YBvF2ojAW3oe35U1F82boje9UGPXX+4QhGwJ3vKZYL1oTKqqjGuJy1rFGy5gxM90RqDVSyf4K4ZbNXEjosr6+EMoFvOYuSDgqzSf5TzjlEwZWGHEJivY9oz11Q8AaJbP+jijWLxpGz1cy+pl1osJ7Opk6bFvwiHybs0BguPr3dNwY4etauupuYRsen3ZA0LhPTwg2ubuK/TQxsNZcZYnxtgp1P5m3EeWdq03qXx6KA+Bx9sj76xsPQ6gEkNyBNecohFNqeU2s1ul5rlKpOz0wMMLqM0eYKWgvoH/cIeblO3TO4yZtdD7pwCabpyAU2J9EoaQTXX0Vlenw3qre7u0JKmaEh5+mgSDX0j7c3+dLj0tminR/FBIVUzUOSfm88gIj0YKVsUPFe9PmCjA9QYUHlEUN3UlkhT1h8a44XpjDQhX2KjnV8mhBomalTE3mpWPMR7AP/8+hW5piHShK8CPzOoGZkzc74lvYnSqCiZ7wq5FjiOWP8L2FqcHvAmJ4tujoVQMRJVZQYk08EHEjufoRE0CVIR+2Vcb9FxUPnf7uXO+/kNuiCGt9T4JvjN7G6rVePXMWgabItPlyj001RofFcJJUVa3vxcfRMGsUe4U7J5oRmNlxImUyPQPn7AGIsLuy1YPpzSalD6DMw/3NwC4n0RTRLfEiOLJBPm5h1dUafseorqhte38ejTNHJaf5EDfQVGw1XKncPNZGgzLQrLlj0BSBRY9PzCDIOZh1KCvE7vixDon0cqvPKRQ89Bj7GFbz0Va3w2HQIjD+uujuJfiyw9cSe1sEXdv2z9S0Q7h70ZmGugCCCMKu6qdC+/FiDa9yJ7B3ht0xI9YqOzhD8/BIvGhy65iiw8BI290oSmkabTvpd5NaDuhLc+FCMTdc1b+8WE2Q2F2b0nDlUgT1BlYP4nfdCaIyK11nnrjUcelcYeZ7eo0="))
  }
  private const val HYBRID_ALG = "p256+mldsa65"
  private const val HYBRID_LABEL = "stella-mobile-ota-pointer"
  private val p256HalfOrder = BigInteger("7FFFFFFF800000007FFFFFFFFFFFFFFFDE737D56D38BCF4279DCE5617E3192A8", 16)
  private val main = Handler(Looper.getMainLooper())
  private val worker = Executors.newSingleThreadExecutor { Thread(it, "stella-ota").apply { priority = Thread.MIN_PRIORITY } }
  private val lock = Any()
  private lateinit var root: File
  private val stateFile get() = File(root, "state.json")
  private val bundlesDir get() = File(root, "bundles")
  private var base: Base? = null
  private var state: JSONObject? = null
  private var settings: Map<String, Any?> = emptyMap()

  /** The bundle this run started (null: the baked one). */
  @Volatile var running: Entry? = null
    private set
  private var trialOver = false
  private var onScreen = false
  private var watchdog: Runnable? = null
  private var settleTask: Runnable? = null
  /** Starts the baked bundle in place of a failed OTA one (App.reload). */
  var fallBack: ((String) -> Unit)? = null

  private val window get() = ((settings["STELLA_OTA_WATCHDOG_S"] as? String)?.toDoubleOrNull() ?: 10.0)
  private val settle get() = ((settings["STELLA_OTA_SETTLE_S"] as? String)?.toDoubleOrNull() ?: 2.0)
  private val server get() = ((settings["STELLA_OTA_BASE"] as? String) ?: "https://dl.stella.sh").trimEnd('/')
  private val enabled get() = settings["STELLA_OTA"] != "0"

  // ── launch ──────────────────────────────────────────────────────────────────────────────────────

  /** The folder of the app.js this launch runs and what the JS hears about it (`env.ota`). */
  fun launchBundle(appDir: File, resources: File, launchSettings: Map<String, Any?>, foreground: Boolean): Pair<File, HashMap<String, Any?>> {
    settings = launchSettings
    root = File(appDir, "stella-ota")
    val b = readBase(resources) ?: run {
      AppLog.write("info", "ota: no ota-base.json in this build; running the baked bundle")
      return resources to HashMap()
    }
    base = b
    val info = hashMapOf<String, Any?>("source" to "baked", "jsVersion" to b.jsVersion.toDouble(), "abi" to b.abi, "channel" to b.channel)
    if (!enabled || b.channel == "none") return resources to info
    synchronized(lock) {
      val s = loadState(b)
      s.optString("inFlight").ifEmpty { null }?.let { f ->
        // The last run of it died on screen before its UI was up for long.
        AppLog.write("error", "ota: bundle ${f.take(12)} didn't survive its last launch; setting it aside")
        addBad(s, f)
        s.remove("inFlight")
        if (entry(s, "current")?.bundleId == f) s.remove("current")
      }
      entry(s, "next")?.let { n ->
        s.remove("next")
        if (n.bundleId == null) s.remove("current") else s.put("current", toJson(n))
      }
      val c = entry(s, "current")
      if (c != null && (c.bundleId == null || isBad(s, c.bundleId) || c.jsVersion <= b.jsVersion)) s.remove("current")
      entry(s, "current")?.let { e ->
        if (e.bundleId != null && OtaRatchet.state(b.channel) != false && !hybridProven(e, b)) {
          AppLog.write("error", "ota: bundle ${e.bundleId.take(12)} has no hybrid signature that verifies and the ${b.channel} channel is (or may be) hybrid-signed; running the baked bundle")
          s.remove("current")
        }
      }
      val cur = entry(s, "current")
      if (cur?.bundleId != null) {
        val dir = File(bundlesDir, cur.bundleId)
        val problem = verify(cur.files, dir)
        if (problem != null) {
          AppLog.write("error", "ota: bundle ${cur.bundleId.take(12)} on disk is damaged ($problem); running the baked bundle")
          dir.deleteRecursively()
          s.remove("current")
        } else {
          running = cur
          onScreen = foreground
          if (foreground) s.put("inFlight", cur.bundleId)
          save(s)
          collectGarbage(s)
          info["source"] = "ota"
          info["jsVersion"] = cur.jsVersion.toDouble()
          info["bundleId"] = cur.bundleId
          AppLog.write("info", "ota: running bundle ${cur.bundleId.take(12)} (jsVersion ${cur.jsVersion}, baked ${b.jsVersion}, abi ${b.abi})")
          return dir to info
        }
      }
      save(s)
      collectGarbage(s)
    }
    AppLog.write("info", "ota: running the baked bundle (jsVersion ${b.jsVersion}, abi ${b.abi}, channel ${b.channel})")
    return resources to info
  }

  /** The JS has started: an OTA bundle's trial begins (main thread). */
  fun started() {
    if (running != null && onScreen) armWatchdog()
  }

  /** The bundle threw while it evaluated (JSRuntime, on the JS thread). */
  fun evaluationThrew(message: String) {
    main.post { failed("it threw while starting: $message") }
  }

  /** js/entry.ts saw the app fail to start or render (`bundle.failed`, main thread). */
  fun bundleFailed(m: JSONObject) {
    failed("${m.optString("reason", "failed")}: ${m.optString("message")}")
  }

  /** A frame showing the UI's first content was drawn (RuneView.onContentDrawn, main thread): once
   *  it stays up for `settle`, this launch is good. Only a drawn frame starts this, never the JS's
   *  word alone, so the watchdog's deadline holds until the UI is really on screen. */
  fun contentVisible() {
    if (running == null || trialOver || settleTask != null || !onScreen || App.contentDrawnMs == 0.0) return
    val t = Runnable {
      settleTask = null
      passed()
    }
    settleTask = t
    main.postDelayed(t, (settle * 1000).toLong())
  }

  /** The app came on screen or left it (App.setVisible, main thread). */
  fun setOnScreen(on: Boolean) {
    if (on && App.firstContentMs > 0 && (running == null || trialOver)) check(false)
    val id = running?.bundleId ?: return
    if (trialOver || on == onScreen) return
    onScreen = on
    if (on) {
      update { it.put("inFlight", id) }
      armWatchdog()
      if (App.contentDrawnMs > 0) contentVisible()
    } else {
      // Off screen before the trial ended: a kill in the background isn't the bundle's doing.
      watchdog?.let { main.removeCallbacks(it) }
      settleTask?.let { main.removeCallbacks(it) }
      settleTask = null
      update { if (it.optString("inFlight") == id) it.remove("inFlight") }
    }
  }

  private fun armWatchdog() {
    watchdog?.let { main.removeCallbacks(it) }
    if (running == null || trialOver) return
    val w = Runnable { if (!trialOver && settleTask == null) failed("its UI wasn't on screen ${window.toInt()} s after it started") }
    watchdog = w
    main.postDelayed(w, (window * 1000).toLong())
  }

  private fun passed() {
    val id = running?.bundleId ?: return
    if (trialOver) return
    trialOver = true
    watchdog?.let { main.removeCallbacks(it) }
    update { if (it.optString("inFlight") == id) it.remove("inFlight") }
    AppLog.write("info", "ota: bundle ${id.take(12)} is up and running")
    main.postDelayed({ check(true) }, 2000)
  }

  private fun failed(why: String) {
    val id = running?.bundleId
    if (id == null || trialOver) {
      AppLog.write("warn", "ota: the running bundle reported a failure (${why.take(200)}); it is the baked one, so it stays")
      return
    }
    trialOver = true
    watchdog?.let { main.removeCallbacks(it) }
    settleTask?.let { main.removeCallbacks(it) }
    AppLog.write("error", "ota: bundle ${id.take(12)} failed (${why.take(300)}); setting it aside for good and starting the baked bundle")
    update { s ->
      addBad(s, id)
      s.remove("inFlight")
      if (entry(s, "current")?.bundleId == id) s.remove("current")
      if (entry(s, "next")?.bundleId == id) s.remove("next")
    }
    running = null
    fallBack?.invoke(why)
  }

  // ── checking for a newer bundle ─────────────────────────────────────────────────────────────────

  /** Reads the channel's pointer for this ABI and stages what it names; at most every 30 min unless `force`. */
  fun check(force: Boolean) {
    worker.execute {
      try { checkNow(force) } catch (e: Throwable) { AppLog.write("warn", "ota: check failed: ${e.message}") }
    }
  }

  private fun checkNow(force: Boolean) {
    val b = base ?: return
    if (!enabled || b.channel == "none") return
    val last = synchronized(lock) { state?.optDouble("lastCheck", 0.0) ?: 0.0 }
    val every = if (BuildConfig.STELLA_DEV) 0.0 else 30 * 60.0
    if (!force && System.currentTimeMillis() / 1000.0 - last < every) return
    update { it.put("lastCheck", System.currentTimeMillis() / 1000.0) }
    // A key per minute: the CDN keeps a pointer (and a 404 from before the first publish) a while.
    val minute = System.currentTimeMillis() / 60000
    val data = fetch("$server/mobile-ota/${b.channel}/android/${b.abi}.json?m=$minute") ?: return
    val (m, pointer) = accept(data, b) ?: return
    val bundleId = if (m.isNull("bundleId")) null else m.getString("bundleId")
    val jsVersion = m.getLong("jsVersion")
    val (floor, bad) = synchronized(lock) { (state?.optLong("floor") ?: 0L) to (bundleId != null && state?.let { isBad(it, bundleId) } == true) }
    if (bad) {
      AppLog.write("info", "ota: the newest bundle ${bundleId?.take(12)} was set aside before; staying on what runs")
      return
    }
    if (jsVersion <= floor || (bundleId != null && jsVersion <= b.jsVersion)) {
      AppLog.write("info", "ota: up to date (newest jsVersion $jsVersion)")
      return
    }
    val files = parseFiles(m.getJSONArray("files"))
    val commit = m.optString("commit").ifEmpty { null }
    if (bundleId == null) {
      AppLog.write("info", "ota: rollback to the baked bundle from the next launch (manifest $jsVersion)")
      update { it.put("next", toJson(Entry(null, jsVersion, emptyList(), commit, pointer))).put("floor", jsVersion) }
      return
    }
    if (jsVersion <= b.jsVersion) return
    if (stage(files, bundleId)) {
      update { it.put("next", toJson(Entry(bundleId, jsVersion, files, commit, pointer))).put("floor", jsVersion) }
      AppLog.write("info", "ota: bundle ${bundleId.take(12)} (jsVersion $jsVersion) is staged for the next launch")
      synchronized(lock) { state?.let { collectGarbage(it) } }
    }
  }

  /** The manifest of a pointer `{manifest, signature, keyId, hybrid?}`, if a trusted key signed exactly its text and it is
   *  for this binary, with the pointer's text when it carried a hybrid signature. Where this build has a hybrid key for the
   *  channel, a `hybrid` signature must verify when present, and one that does ratchets the channel: from then on a pointer
   *  without one is refused. */
  private fun accept(data: ByteArray, b: Base): Pair<JSONObject, String?>? {
    val p = try { JSONObject(String(data, Charsets.UTF_8)) } catch (_: Throwable) { null }
    val text = p?.optString("manifest")?.ifEmpty { null }
    val sig = p?.optString("signature")?.ifEmpty { null }
    val keyId = p?.optString("keyId")
    if (text == null || sig == null) { AppLog.write("warn", "ota: the pointer isn't one"); return null }
    val hybrid = p.optJSONObject("hybrid")
    val hybridKnown = hybridKeys.any { it.channel == b.channel }
    val hybridId = hybrid?.optString("keyId")
    if (hybrid != null && hybridKnown) {
      if (hybridSigned(p, b.channel) == null) { AppLog.write("error", "ota: the manifest's hybrid signature doesn't verify with a key this build trusts ($hybridId); ignoring it"); return null }
    } else {
      if (OtaRatchet.state(b.channel) != false) {
        AppLog.write("error", "ota: the pointer has no hybrid signature and the ${b.channel} channel is hybrid-signed; ignoring it")
        return null
      }
      val key = keys.firstOrNull { it.first == keyId && it.second == b.channel }
      val ok = key != null && try {
        val pub = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.decode(key.third, Base64.DEFAULT)))
        Signature.getInstance("SHA256withECDSA").run {
          initVerify(pub)
          update(text.toByteArray(Charsets.UTF_8))
          verify(Base64.decode(sig, Base64.DEFAULT))
        }
      } catch (_: Throwable) { false }
      if (!ok) { AppLog.write("error", "ota: the manifest's signature doesn't verify with a key this build trusts ($keyId); ignoring it"); return null }
    }
    val m = try { JSONObject(text) } catch (_: Throwable) { null } ?: return null
    if (m.optInt("format") != 1 || m.optString("platform") != "android" || m.optString("channel") != b.channel || m.optString("abi") != b.abi) {
      AppLog.write("error", "ota: the signed manifest is for ${m.optString("platform")}/${m.optString("channel")}/${m.optString("abi")}, not this binary")
      return null
    }
    if (!m.isNull("bundleId")) {
      val files = try { parseFiles(m.getJSONArray("files")) } catch (_: Throwable) { return null }
      val id = hex(sha256(files.joinToString("") { "${it.path}\u0000${it.sha256}\n" }.toByteArray(Charsets.UTF_8)))
      if (id != m.optString("bundleId") || files.none { it.path == "app.js" } || !files.all { safe(it.path) && it.sha256.length == 64 && it.size >= 0 }) {
        AppLog.write("error", "ota: the signed manifest's file list is malformed")
        return null
      }
    }
    if (hybrid == null || !hybridKnown) return m to null
    if (OtaRatchet.state(b.channel) != true) {
      if (!OtaRatchet.engage(b.channel)) { AppLog.write("error", "ota: couldn't record that the ${b.channel} channel is hybrid-signed; ignoring the pointer"); return null }
      AppLog.write("info", "ota: the ${b.channel} channel is hybrid-signed ($hybridId); pointers without a hybrid signature are refused from now on")
    }
    return m to String(data, Charsets.UTF_8)
  }

  /** The manifest text of pointer `p` when its `hybrid` signature verifies with this build's hybrid key for `channel`. */
  private fun hybridSigned(p: JSONObject, channel: String): String? {
    val text = p.optString("manifest").ifEmpty { null } ?: return null
    val hybrid = p.optJSONObject("hybrid") ?: return null
    if (hybrid.optString("alg") != HYBRID_ALG) return null
    val key = hybridKeys.firstOrNull { it.id == hybrid.optString("keyId") && it.channel == channel } ?: return null
    val classical = keys.firstOrNull { it.first == key.classical && it.second == channel } ?: return null
    val sig = try { Base64.decode(hybrid.optString("signature"), Base64.DEFAULT) } catch (_: Throwable) { return null }
    return if (hybridValid(sig, text, classical.third, key.mldsa65)) text else null
  }

  /** Whether `e` came from a hybrid-signed pointer for this binary, checked again from the pointer it keeps: the OTA state
   *  is a file a bundle could rewrite, so nothing in it is taken on its word. */
  private fun hybridProven(e: Entry, b: Base): Boolean = try {
    val text = e.pointer?.let { hybridSigned(JSONObject(it), b.channel) }
    val m = text?.let { JSONObject(it) }
    m != null && m.optString("platform") == "android" && m.optString("channel") == b.channel && m.optString("abi") == b.abi &&
      !m.isNull("bundleId") && m.optString("bundleId") == e.bundleId && m.optLong("jsVersion") == e.jsVersion &&
      parseFiles(m.getJSONArray("files")) == e.files
  } catch (_: Throwable) { false }

  /** A `p256+mldsa65` signature (packages/contracts/pq-hybrid.ts) over `text`: both halves sign
   *  "stella-hybrid-sig-v1" 0 alg 0 label 0 text; P-256 r||s (low S) over SHA-256, then pure ML-DSA-65 with an empty context. */
  private fun hybridValid(sig: ByteArray, text: String, classicalSpki: String, mldsa65: String): Boolean = try {
    val pqPub = Base64.decode(mldsa65, Base64.DEFAULT)
    if (sig.size != 64 + 3309 || pqPub.size != 1952) false else {
      val signed = ByteArrayOutputStream().apply {
        write("stella-hybrid-sig-v1".toByteArray(Charsets.UTF_8))
        for (part in listOf(HYBRID_ALG, HYBRID_LABEL, text)) {
          write(0)
          write(part.toByteArray(Charsets.UTF_8))
        }
      }.toByteArray()
      val r = BigInteger(1, sig.copyOfRange(0, 32))
      val s = BigInteger(1, sig.copyOfRange(32, 64))
      val pub = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.decode(classicalSpki, Base64.DEFAULT)))
      val classicalOk = s <= p256HalfOrder && Signature.getInstance("SHA256withECDSA").run {
        initVerify(pub)
        update(signed)
        verify(derSignature(r, s))
      }
      classicalOk && MLDSASigner().run {
        init(false, MLDSAPublicKeyParameters(MLDSAParameters.ml_dsa_65, pqPub))
        update(signed, 0, signed.size)
        verifySignature(sig.copyOfRange(64, sig.size))
      }
    }
  } catch (_: Throwable) { false }

  private fun derSignature(r: BigInteger, s: BigInteger): ByteArray {
    fun integer(v: BigInteger) = v.toByteArray().let { byteArrayOf(0x02, it.size.toByte()) + it }
    val body = integer(r) + integer(s)
    return byteArrayOf(0x30, body.size.toByte()) + body
  }

  /** Downloads the files into a staging folder, checks each, then renames the folder into place. */
  private fun stage(files: List<FileEntry>, id: String): Boolean {
    val dest = File(bundlesDir, id)
    if (verify(files, dest) == null) return true
    val staging = File(root, "staging-$id")
    staging.deleteRecursively()
    try {
      staging.mkdirs()
      for (f in files) {
        val data = fetch("$server/mobile-ota/files/${f.sha256}") ?: return false
        if (data.size.toLong() != f.size || hex(sha256(data)) != f.sha256) {
          AppLog.write("error", "ota: ${f.path} doesn't match its manifest (size or SHA-256); not staging ${id.take(12)}")
          return false
        }
        val to = File(staging, f.path)
        to.parentFile?.mkdirs()
        val tmp = File(to.path + ".part")
        tmp.outputStream().use { it.write(data); it.fd.sync() }
        if (!tmp.renameTo(to)) return false
      }
      verify(files, staging)?.let { AppLog.write("error", "ota: the staged files don't read back ($it)"); return false }
      bundlesDir.mkdirs()
      dest.deleteRecursively()
      return staging.renameTo(dest)
    } catch (e: Throwable) {
      AppLog.write("error", "ota: staging ${id.take(12)} failed: ${e.message}")
      return false
    } finally {
      staging.deleteRecursively()
    }
  }

  private fun fetch(url: String): ByteArray? = try {
    val c = URL(url).openConnection() as HttpURLConnection
    c.connectTimeout = 15000
    c.readTimeout = 30000
    c.useCaches = false
    c.setRequestProperty("User-Agent", App.userAgent)
    try {
      when (c.responseCode) {
        200 -> c.inputStream.use { it.readBytes() }
        404 -> null
        else -> { AppLog.write("warn", "ota: ${url.substringAfterLast('/')} → ${c.responseCode}"); null }
      }
    } finally { c.disconnect() }
  } catch (e: Throwable) {
    AppLog.write("warn", "ota: ${url.substringAfterLast('/')}: ${e.message}")
    null
  }

  // ── state ───────────────────────────────────────────────────────────────────────────────────────

  private fun readBase(resources: File): Base? = try {
    val j = JSONObject(File(resources, "ota-base.json").readText())
    Base(j.getString("abi"), j.getLong("jsVersion"), j.getString("channel"))
  } catch (_: Throwable) { null }

  /** The saved state, or a fresh one when this binary's native side differs (no old bundle may run on it). */
  private fun loadState(b: Base): JSONObject {
    val saved = try { JSONObject(stateFile.readText()) } catch (_: Throwable) { null }
    val s = if (saved != null && saved.optString("abi") == b.abi) {
      if (saved.optLong("bakedVersion") != b.jsVersion) {
        saved.put("bakedVersion", b.jsVersion)
        saved.put("floor", maxOf(saved.optLong("floor"), b.jsVersion))
      }
      saved
    } else {
      root.deleteRecursively()
      JSONObject().put("abi", b.abi).put("bakedVersion", b.jsVersion).put("floor", b.jsVersion).put("bad", JSONArray()).put("lastCheck", 0.0)
    }
    state = s
    return s
  }

  /** Written whole to a new file, then renamed over the old one. */
  private fun save(s: JSONObject) {
    state = s
    root.mkdirs()
    val tmp = File(root, "state.json.part")
    tmp.outputStream().use { it.write(s.toString().toByteArray(Charsets.UTF_8)); it.fd.sync() }
    tmp.renameTo(stateFile)
  }

  private fun update(change: (JSONObject) -> Unit) = synchronized(lock) {
    val s = state ?: return@synchronized
    change(s)
    save(s)
  }

  private fun isBad(s: JSONObject, id: String): Boolean {
    val a = s.optJSONArray("bad") ?: return false
    return (0 until a.length()).any { a.optString(it) == id }
  }

  private fun addBad(s: JSONObject, id: String) {
    if (isBad(s, id)) return
    (s.optJSONArray("bad") ?: JSONArray().also { s.put("bad", it) }).put(id)
  }

  private fun entry(s: JSONObject, key: String): Entry? {
    val j = s.optJSONObject(key) ?: return null
    return Entry(if (j.isNull("bundleId")) null else j.optString("bundleId"), j.optLong("jsVersion"), parseFiles(j.optJSONArray("files") ?: JSONArray()), j.optString("commit").ifEmpty { null }, j.optString("pointer").ifEmpty { null })
  }

  private fun toJson(e: Entry) = JSONObject()
    .put("bundleId", e.bundleId ?: JSONObject.NULL)
    .put("jsVersion", e.jsVersion)
    .put("files", JSONArray().apply { for (f in e.files) put(JSONObject().put("path", f.path).put("sha256", f.sha256).put("size", f.size)) })
    .put("commit", e.commit ?: JSONObject.NULL)
    .apply { e.pointer?.let { put("pointer", it) } }

  private fun parseFiles(a: JSONArray) = (0 until a.length()).map {
    val f = a.getJSONObject(it)
    FileEntry(f.getString("path"), f.getString("sha256"), f.getLong("size"))
  }

  /** Bundle folders nothing names any more, and staging a stopped run left (only when none is under way). */
  private fun collectGarbage(s: JSONObject) {
    val keep = setOfNotNull(entry(s, "current")?.bundleId, entry(s, "next")?.bundleId, running?.bundleId)
    bundlesDir.listFiles()?.forEach { if (it.name !in keep) it.deleteRecursively() }
    root.listFiles()?.forEach { if (it.name.startsWith("staging-")) it.deleteRecursively() }
  }

  /** null when every file is there with its size and SHA-256, else what isn't. */
  private fun verify(files: List<FileEntry>, dir: File): String? {
    if (files.isEmpty()) return "no files"
    for (f in files) {
      val file = File(dir, f.path)
      if (!safe(f.path) || !file.isFile) return "${f.path} is missing"
      if (file.length() != f.size || hex(sha256(file.readBytes())) != f.sha256) return "${f.path} differs"
    }
    return null
  }

  /** `app.js` or a file under `assets/`, never outside the bundle's folder. */
  private fun safe(path: String): Boolean {
    if (path == "app.js") return true
    if (!path.startsWith("assets/") || path.contains("..") || path.contains("//")) return false
    return path.all { it.isLetterOrDigit() && it.code < 128 || it in "._-/" }
  }

  private fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)
  private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
}

/**
 * Which OTA channels are hybrid-signed on this phone: one-way, set by `Ota.accept` after a valid
 * hybrid signature and never cleared. An AndroidKeyStore entry per channel: no JS bundle reaches the
 * keystore (its file bridge reaches the app's files, SecureValues only its own alias), and an app
 * update or OTA state reset leaves it; it goes only with the app's data (uninstall, Clear storage).
 */
object OtaRatchet {
  private val known = mutableSetOf<String>()
  private fun alias(channel: String) = "stella-ota-ratchet-$channel"

  /** true: engaged; false: not; null: the keystore can't say now, which `Ota.accept` treats as engaged. */
  @Synchronized fun state(channel: String): Boolean? {
    if (channel in known) return true
    return try {
      val engaged = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.containsAlias(alias(channel))
      if (engaged) known += channel
      engaged
    } catch (e: Throwable) {
      AppLog.write("warn", "ota: the hybrid ratchet for $channel can't be read: ${e.message}")
      null
    }
  }

  @Synchronized fun engage(channel: String): Boolean {
    if (state(channel) == true) return true
    return try {
      KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder(alias(channel), KeyProperties.PURPOSE_ENCRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
      }.generateKey()
      known += channel
      true
    } catch (e: Throwable) {
      AppLog.write("warn", "ota: the hybrid ratchet for $channel can't be written: ${e.message}")
      false
    }
  }
}
