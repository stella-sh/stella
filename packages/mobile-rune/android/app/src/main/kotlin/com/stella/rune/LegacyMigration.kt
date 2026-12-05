package com.stella.rune

import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec

/**
 * Takes over what the React Native app (packages/mobile, Play's `com.fromyou.stella`, last v30 =
 * release/mobile-1.0.49) left on this phone when this app replaces it in place, before the JS starts.
 * On a fresh install, or under another application ID, there is nothing to find and nothing happens.
 *
 * Where the earlier app kept things, and where each goes:
 *
 * Secure store (expo-secure-store 57: the `SecureStore` preferences file, each item `key_v1-<name>`
 * → `{ct, iv, tlen, scheme:"aes", usesKeystoreSuffix, keystoreAlias:"key_v1"}`, AES-GCM under the
 * AndroidKeyStore key `AES/GCM/NoPadding:key_v1:keystoreUnauthenticated`, or for items from before
 * 2024 the bare `<name>` under `AES/GCM/NoPadding:key_v1`). A self-hosted server's items carry
 * `srv.<server id>.` before the name, as this app's do.
 * - each server's session token and cached session → this app's secure store (js/servers.ts keys);
 * - the server list and the active server → the same keys in this app's storage;
 * - the computer chats run on (`execution-target`) → desktop-ui's execution-target key, per server;
 * - the phone's id (`phone-access.mobile-device-id`) → its push id (ui/native/push.ts) and, per
 *   server, its saved-logins device id (ui/saved-values/device.ts), with that device's sealing and
 *   signing keys and its trusted roster (same names), so saved logins sealed to it still open;
 * - settled without a copy: the list of a server's keys (bookkeeping), the AI-data consent (this
 *   app asks for its own disclosure), the retired guest mode, and the old relayed phone-access
 *   records (the account keeps those approvals under the same phone id, which moves).
 *
 * Direct device link (crate stella-p2p, `noBackupFilesDir/stella-p2p`): this phone's device key and
 * the computers it paired with → `files/p2p`, where the same crate reads them here.
 *
 * AsyncStorage (`databases/RKStorage`, table `catalystLocalStorage`):
 * - messages that hadn't gone out to Stella: the cloud chat's and CarPlay's outboxes
 *   (`stella-mobile-cloud-chat-outbox-v1`, `stella-mobile-carplay-chat-outbox-v1`) → staged as they
 *   were under `stella-mobile.legacy-outbox.v1` for js/legacy-import.ts (shared with iOS), which
 *   writes each into this app's outbox under the same account, conversation and send id, so it goes
 *   out as if sent here and one the server already took isn't taken twice (one with attachments
 *   waits there, not sent, for them to be attached again). Staged once: `react-native.v2.copied`
 *   keeps a later run from staging them again after the JS moved them;
 * - messages that hadn't gone out to a paired computer (`stella-p2p-outbox-v1:<computer id>`, kept
 *   by computer, with no account or conversation of their own, so they can't become outbox entries)
 *   → `stella-mobile.legacy-unsent.v1`, which the phone shows above the composer to put back and
 *   send, or discard (js/legacy-unsent.ts); their picked files are copied out of the earlier app's
 *   cache into `files/legacy-unsent/`;
 * - how the app looks (`stella-color-mode`, `stella-theme-id`, `stella-custom-base`,
 *   `stella-gradient-mode`, `stella-gradient-color`) and its language (`stella:locale`) → the same keys,
 *   with no colour mode stored being its default, dark;
 * - which chat is each computer's (`stella-p2p-chats-v1`) → the same key; the computer a signed-out
 *   launch reopened (`stella-p2p-paired-v1` + `stella-p2p-last-computer-v1`) → computer mode;
 * - Views' storage (`stella-views:synced:v2:<account>:<view>`, `stella-views:synced:v1:<view>`,
 *   `stella-views:v1:<view key>`, synced records with their unsynced changes) → the phone's view
 *   storage files (js/replace/web/views/storage.ts);
 * - the onboarding seen → this app's onboarding marked done;
 * - settled without a copy: caches of what the server keeps (transcripts, journals, sync states, the
 *   apps list, View reads, sent-picture previews), one-time notices, the last tab and files layout,
 *   and switches this app has no counterpart for: "Notifications" off (it only silenced the earlier
 *   app's own repeats of a question; this app doesn't repeat them on the phone, the account's
 *   policy decides), automatic read-aloud and live voice (off until turned on again in Account, as on iOS).
 * Anything else stays where it is, untouched.
 *
 * expo-sqlite caches (`files/SQLite/stella-chat-index.db`, `stella-mobile-transcripts.db`): copies of
 * the server's chats, removed.
 *
 * How it runs: everything is read first, and any read that fails (the database won't open, the
 * KeyStore is busy) stops the run with nothing changed; it runs again at the next launch, every
 * launch, until it succeeds. Then the copies are written (a value this app already has stays, but
 * for the look, language and onboarding it set on its own before any run's copies read back), read
 * back and compared, and only then is what was copied or settled removed from the earlier app's
 * storage, item by item: a key nothing here took stays in its database, and the database, the
 * secure store's file and its KeyStore keys go only once they hold nothing else. The run is marked
 * done (`react-native.v2`) after that. Each step can repeat without doubling anything: copies skip
 * what is there, the outboxes are staged once, and a computer's message keeps its id and one
 * already resent or discarded isn't added again.
 * What can't be read by anyone (a KeyStore key the system invalidated) is settled as lost: that
 * account signs in again, and `stella-mobile.migration.v1` says so for the sign-in screen.
 */
object LegacyMigration {
  private const val DONE_PREFS = "stella-rune-migrations"
  /** Written once the copies were read back and the earlier app's copies of them are gone. */
  private const val DONE_KEY = "react-native.v2"
  private const val RUNS_KEY = "react-native.v2.runs"
  /**
   * Set once a run's copies read back. From then on the outboxes aren't staged again (the JS may
   * have moved them on since) and this app's own choices of look, language and onboarding stand.
   */
  private const val COPIED_FLAG = "react-native.v2.copied"
  /** In the app's storage, beside the server registry (the UI never sees `stella-mobile.` keys). */
  const val RESULT_KEY = "stella-mobile.migration.v1"
  const val UNSENT_KEY = "stella-mobile.legacy-unsent.v1"
  /** Ids the person already resent or discarded (js/legacy-unsent.ts): a run never adds them again. */
  const val UNSENT_HANDLED_KEY = "stella-mobile.legacy-unsent.handled.v1"
  /** js/legacy-import.ts: `{version: 1, scope, cloud}`, cloud being the outbox records' JSON array. */
  const val STAGED_OUTBOX_KEY = "stella-mobile.legacy-outbox.v1"

  private const val EXPO_PREFS = "SecureStore"
  private const val EXPO_SERVICE = "key_v1"
  private const val EXPO_CIPHER = "AES/GCM/NoPadding"
  private val EXPO_ALIASES = listOf("$EXPO_CIPHER:$EXPO_SERVICE:keystoreUnauthenticated", "$EXPO_CIPHER:$EXPO_SERVICE:keystoreAuthenticated", "$EXPO_CIPHER:$EXPO_SERVICE")

  private const val RN_SESSION_TOKEN = "stella-mobile_session_token"
  private const val RN_SESSION_DATA = "stella-mobile_session_data"
  private const val RN_EXECUTION_TARGET = "stella-mobile.execution-target.v1"
  private const val RN_DEVICE_ID = "stella-mobile_phone-access.mobile-device-id"
  private const val RN_SERVERS = "stella-mobile.servers.v1"
  private const val RN_ACTIVE_SERVER = "stella-mobile.active-server.v1"
  private val SAVED_VALUES_KEYS = setOf(
    "stella.savedValues.deviceKey.v1",
    "stella.savedValues.signKey.v1",
    "stella.savedValues.trust.v1",
    "stella.savedValues.hybridSealKey.v1",
    "stella.savedValues.hybridSignSeed.v1",
  )
  /** Post-quantum pins (contracts/user-ask-seal.ts `hybridPinKey`): same names in both apps; Rune keeps them in its plain storage. */
  private const val HYBRID_PIN_PREFIX = "stella.pq.seen.v1."
  private const val LEGACY_USER_ASK_PINS = "stella.userAsk.hybridPeers.v1"
  /** Secure items settled without a copy (see the class comment). */
  private val RN_SECURE_SETTLED = setOf(
    "stella-mobile_ai-data-consent-v5",
    "stella-mobile_ai-data-consent-selfhosted-v2",
    "stella-mobile_guest-mode",
    "stella-mobile_phone-access.preferred-desktop-device-id",
    "stella-mobile_phone-access.paired-desktop-ids",
    "stella-app-attest.key-id",
    "stella-app-attest.attested",
  )
  private val RN_SECURE_SETTLED_PREFIXES = listOf("stella-mobile.server-keys.", "stella-mobile_phone-access.desktop.")

  /** desktop-ui's auth-storage keys, which js/servers.ts keeps in the secure store. */
  private const val SESSION_TOKEN = "better-auth_session_token"
  private const val CACHED_SESSION = "stella_auth_cached_session"
  private const val IDENTITY_INTENT = "stella_auth_identity_intent"
  private const val EXECUTION_TARGET = "stella.execution-target.v1"
  /** ui/native/push.ts: the phone's id with the backend (one for every server). */
  private const val DEVICE_ID = "stella-mobile-device-id"
  /** ui/saved-values/device.ts: this phone among the account's saved-logins devices, per server. */
  private const val SAVED_VALUES_DEVICE_ID = "stella.phone.deviceId.v1"
  /** ui/computer/computer-mode.ts: the computer whose chat the phone opens into. */
  private const val PHONE_COMPUTER = "stella-phone-computer"
  /** js/onboarding-gate.ts. */
  private const val ONBOARDING = "stella-phone-onboarding"

  private const val P2P_CHATS = "stella-p2p-chats-v1"
  private const val P2P_PAIRED = "stella-p2p-paired-v1"
  private const val P2P_LAST = "stella-p2p-last-computer-v1"
  private const val P2P_OUTBOX = "stella-p2p-outbox-v1:"
  private val CLOUD_OUTBOXES = setOf("stella-mobile-cloud-chat-outbox-v1", "stella-mobile-carplay-chat-outbox-v1")
  private const val ONBOARDING_SEEN = "stella-mobile:onboarding-seen"
  private const val LOCALE = "stella:locale"
  /** Same key, same meaning, in both apps. */
  private const val COLOR_MODE = "stella-color-mode"
  private val APPEARANCE = setOf(COLOR_MODE, "stella-theme-id", "stella-custom-base", "stella-gradient-mode", "stella-gradient-color")
  /** AsyncStorage keys settled without a copy (see the class comment). */
  private val ASYNC_SETTLED = setOf(
    P2P_PAIRED, P2P_LAST,
    "stella-mobile-offline-chat-v1", "stella-mobile-carplay-chat-v1",
    "stella-mobile-chat-sync-state-v1", "stella-mobile-carplay-sync-state-v1",
    "stella-mobile-cloud-journal-v1", "stella-mobile-carplay-journal-v1",
    "stella-mobile-chat-index-rebuild-required-v1", "stella-mobile-transcript-cleanup-required-v1",
    "stella-mobile-chat-account-cleanup-required-v1", "stella-mobile-chat-account-canonical-cleared-v1",
    "stella-mobile-chat-account-index-cleared-v1",
    "stella-notification_actions_handled", "stella-mobile_notifications.muted",
    "stella-mobile.read-aloud-enabled", "stella-mobile_voice.enabled",
    "stella-mobile:last-main-tab", "stella-mobile:files-view", "stella-mobile:onboarding-progress",
    "stella-mobile.composer-model-picker-pinned", "stella-mobile.chatgpt-plan-welcome-shown",
    "stella.email.seenAt", "stella-app-attest.key-id", "stella-app-attest.attested",
  )
  private val ASYNC_SETTLED_PREFIXES = listOf(
    "stella-mobile-chat-transcript-pages-v1", "stella-mobile:view:v2:", "stella.apps.v1:",
    "stella-p2p-previews-v1:", "stella-mobile.claude-sync-notice-seen",
  )
  private const val VIEWS_SYNCED_V2 = "stella-views:synced:v2:"
  private const val VIEWS_SYNCED_V1 = "stella-views:synced:v1:"
  private const val VIEWS_LOCAL_V1 = "stella-views:v1:"
  private val SQLITE_CACHES = listOf("stella-chat-index.db", "stella-mobile-transcripts.db")

  /** A server's scope as both apps write it: Stella's own at the top level, `srv.<id>.` for a self-hosted one. */
  private val SCOPED = Regex("^(srv\\.s_[A-Za-z0-9_]+\\.)(.+)$")
  /** AsyncStorage values are read in pieces: Android's cursor window holds about 2 MB. */
  private const val CHUNK_CHARS = 400_000
  private const val MAX_ATTACHMENT_BYTES = 200L * 1024 * 1024

  /** A failure that leaves everything as it was; the next launch tries again. */
  private class Retry(message: String) : Exception(message)

  fun run(context: Context) {
    val done = context.getSharedPreferences(DONE_PREFS, Context.MODE_PRIVATE)
    if (done.getBoolean(DONE_KEY, false)) return
    val src = Sources(context)
    if (!src.any()) {
      done.edit().putBoolean(DONE_KEY, true).commit()
      return
    }
    val runs = done.getInt(RUNS_KEY, 0) + 1
    done.edit().putInt(RUNS_KEY, runs).commit()
    val plain = context.getSharedPreferences(JSRuntime.STORAGE_PREFS, Context.MODE_PRIVATE)
    try {
      val plan = read(context, src, plain, done.getBoolean(COPIED_FLAG, false))
      write(plan, plain)
      verify(plan, plain)
      if (!done.getBoolean(COPIED_FLAG, false) && !done.edit().putBoolean(COPIED_FLAG, true).commit()) throw Retry("the copies' mark didn't write")
      val left = cleanUp(context, src, plan)
      if (left.isEmpty()) {
        done.edit().putBoolean(DONE_KEY, true).commit()
        AppLog.write("info", "took over the earlier app's data (run $runs): ${plan.result}")
      } else {
        AppLog.write("warn", "took over the earlier app's data (run $runs) but couldn't remove ${left.joinToString()}; the next launch finishes")
      }
    } catch (e: Retry) {
      AppLog.write("warn", "the earlier app's data wasn't taken over (run $runs), all of it stays for the next launch: ${e.message}")
      notePending(plain, e.message ?: "")
    } catch (e: Throwable) {
      AppLog.write("error", "taking over the earlier app's data failed (run $runs), all of it stays for the next launch: ${e.javaClass.simpleName} ${e.message}")
      notePending(plain, e.javaClass.simpleName)
    }
  }

  /** The earlier app's places on this phone. */
  private class Sources(context: Context) {
    val expo: SharedPreferences = context.getSharedPreferences(EXPO_PREFS, Context.MODE_PRIVATE)
    val p2p = File(context.noBackupFilesDir, "stella-p2p")
    val rkStorage: File = context.getDatabasePath("RKStorage")
    val sqliteCaches = SQLITE_CACHES.flatMap { name -> listOf("", "-wal", "-shm", "-journal").map { File(File(context.filesDir, "SQLite"), name + it) } }
    fun any() = expo.all.isNotEmpty() || p2p.isDirectory || rkStorage.isFile || sqliteCaches.any { it.exists() }
  }

  /** What a run copies and, once the copies read back, removes from the earlier app. */
  private class Plan {
    /** Keys that go into this app's storage when it doesn't have them. */
    val plain = LinkedHashMap<String, String>()
    val secure = LinkedHashMap<String, String>()
    /** Files that go into place when not there yet (view storage). */
    val files = LinkedHashMap<File, String>()
    /** Picked files of unsent messages: from the earlier app's cache to this app's own folder. */
    val copies = LinkedHashMap<File, File>()
    /** The unsent list, merged with what this app already has; replaces the stored list. */
    var unsent: JSONArray? = null
    var unsentIds = emptyList<String>()
    /** The outboxes staged for js/legacy-import.ts, when this run stages them. */
    var staged: String? = null
    var deviceLink: File? = null
    var deviceLinkTo: File? = null
    /** What got written this run, to read back: keys present before are only checked to be there. */
    val wrotePlain = HashSet<String>()
    val wroteSecure = HashSet<String>()
    /** Earlier-app items that may go once the copies read back. */
    val expoSettled = HashSet<String>()
    val asyncSettled = HashSet<String>()
    var deviceLinkSettled = false
    /** Earlier-app items nothing here took, by name only. */
    val kept = ArrayList<String>()
    var result = JSONObject()
  }

  // ---------------------------------------------------------------- read

  private fun read(context: Context, src: Sources, plain: SharedPreferences, copiedBefore: Boolean): Plan {
    val plan = Plan()
    val expo = readExpo(src.expo)
    val async = readAsyncStorage(src.rkStorage)
    fun putPlain(key: String, value: String) {
      if (!plain.contains(key)) plan.plain.putIfAbsent(key, value)
    }
    // The person's choices of look, language and onboarding: until a run's copies read back, what
    // this app wrote meanwhile is its first-run default (a launch whose run failed wrote it), so the
    // earlier app's choice replaces it.
    fun putChoice(key: String, value: String) {
      if (copiedBefore) putPlain(key, value) else plan.plain[key] = value
    }
    fun putSecure(key: String, value: String) {
      if (!SecureValues.has(key) && !plain.contains(key)) plan.secure.putIfAbsent(key, value)
    }

    // Secure store.
    var sessions = 0
    var hostedSession = false
    var activeScope = ""
    for ((name, value) in expo.readable) {
      val m = SCOPED.matchEntire(name)
      val scope = m?.groupValues?.get(1) ?: ""
      val bare = m?.groupValues?.get(2) ?: name
      val settled = when {
        scope.isEmpty() && name == RN_SERVERS -> { putPlain(RN_SERVERS, value); true }
        scope.isEmpty() && name == RN_ACTIVE_SERVER -> {
          putPlain(RN_ACTIVE_SERVER, value)
          if (value.trim().startsWith("s_")) activeScope = "srv.${value.trim()}."
          true
        }
        bare == RN_SESSION_TOKEN -> {
          if (value.isNotBlank()) {
            putSecure("$scope$SESSION_TOKEN", value.trim())
            // A launch whose run failed may have marked this server signed out on purpose; the
            // session coming in says otherwise.
            if ("$scope$SESSION_TOKEN" in plan.secure && plain.getString("$scope$IDENTITY_INTENT", null) != "connected") plan.plain["$scope$IDENTITY_INTENT"] = "connected"
            sessions += 1
            if (scope.isEmpty()) hostedSession = true
          }
          true
        }
        bare == RN_SESSION_DATA -> { if (value != "null" && value.isNotBlank()) putSecure("$scope$CACHED_SESSION", value); true }
        bare == RN_EXECUTION_TARGET -> { executionTarget(value)?.let { putPlain("$scope$EXECUTION_TARGET", it) }; true }
        bare == RN_DEVICE_ID -> {
          if (value.isNotBlank()) {
            if (scope.isEmpty()) putPlain(DEVICE_ID, value.trim())
            putSecure("$scope$SAVED_VALUES_DEVICE_ID", value.trim())
          }
          true
        }
        bare in SAVED_VALUES_KEYS -> { if (value.isNotBlank()) putSecure("$scope$bare", value); true }
        scope.isEmpty() && (bare.startsWith(HYBRID_PIN_PREFIX) || bare == LEGACY_USER_ASK_PINS) -> {
          if (plain.getString(bare, null) == null) putPlain(bare, value)
          true
        }
        bare in RN_SECURE_SETTLED || RN_SECURE_SETTLED_PREFIXES.any { bare.startsWith(it) } -> true
        else -> false
      }
      if (settled) plan.expoSettled += expo.stored[name].orEmpty() else plan.kept += "secure:$bare"
    }
    // Items nobody can read again (their KeyStore key is gone): settled as lost.
    for (name in expo.lost) plan.expoSettled += expo.stored[name].orEmpty()
    for (name in expo.locked) plan.kept += "secure:${SCOPED.matchEntire(name)?.groupValues?.get(2) ?: name}"
    val lostSessions = expo.lost.count { (SCOPED.matchEntire(it)?.groupValues?.get(2) ?: it) == RN_SESSION_TOKEN }

    // Device link.
    val linkTo = File(context.filesDir, "p2p")
    var computers = linkTo.isDirectory && !linkTo.listFiles().isNullOrEmpty()
    if (src.p2p.isDirectory) {
      val files = src.p2p.walkTopDown().filter { it.isFile }.toList()
      when {
        files.isEmpty() -> plan.deviceLinkSettled = true
        !computers -> {
          plan.deviceLink = src.p2p
          plan.deviceLinkTo = linkTo
          plan.deviceLinkSettled = true
          computers = true
        }
        sameTree(src.p2p, linkTo) -> plan.deviceLinkSettled = true
        // This app made a link of its own before the earlier one could move (an earlier run failed):
        // the earlier one stays where it is.
        else -> plan.kept += "device-link"
      }
    }

    // AsyncStorage.
    val unsent = ArrayList<JSONObject>()
    val handled = HashSet<String>().apply {
      plain.getString(UNSENT_HANDLED_KEY, null)?.let { raw -> runCatching { JSONArray(raw) }.getOrNull()?.let { for (i in 0 until it.length()) add(it.optString(i)) } }
    }
    val unsentFiles = File(context.filesDir, "legacy-unsent")
    val outbox = JSONArray()
    var views = 0
    var onboardingSeen = false
    for (key in async.keys) {
      val value = async.values[key]
      val settled: Boolean = when {
        key == P2P_CHATS -> { value?.let { putPlain(key, it) }; true }
        key in APPEARANCE -> { value?.let { putChoice(key, it) }; true }
        key == LOCALE -> {
          value?.let {
            putChoice(LOCALE, it)
            if (activeScope.isNotEmpty()) putChoice("$activeScope$LOCALE", it)
          }
          true
        }
        key == ONBOARDING_SEEN -> { onboardingSeen = value == "1"; true }
        // Staged by an earlier run (and maybe moved on by the JS since): not again.
        key in CLOUD_OUTBOXES -> value == null || copiedBefore || cloudOutbox(value, outbox)
        key.startsWith(P2P_OUTBOX) -> value == null || p2pOutbox(value, key.removePrefix(P2P_OUTBOX), unsentFiles, plan, unsent)
        key.startsWith(VIEWS_SYNCED_V2) || key.startsWith(VIEWS_SYNCED_V1) || key.startsWith(VIEWS_LOCAL_V1) -> {
          val target = when {
            key.startsWith(VIEWS_SYNCED_V2) -> "synced:v2:" + key.removePrefix(VIEWS_SYNCED_V2)
            key.startsWith(VIEWS_SYNCED_V1) -> "synced:v2::" + key.removePrefix(VIEWS_SYNCED_V1)
            else -> "local:" + key.removePrefix(VIEWS_LOCAL_V1)
          }
          val record = value?.let { runCatching { JSONObject(it) }.getOrNull() }
          when {
            value == null -> true
            record == null -> false
            else -> {
              val file = File(File(File(context.filesDir, "Documents"), "stella-views"), "${encodeUriComponent(target)}.json")
              // The phone's own storage for this view, made while an earlier run kept failing, wins.
              if (!file.exists()) plan.files[file] = value
              views += 1
              true
            }
          }
        }
        key in ASYNC_SETTLED || ASYNC_SETTLED_PREFIXES.any { key.startsWith(it) } -> true
        else -> false
      }
      if (settled) plan.asyncSettled += key else plan.kept += "async:$key"
    }

    // The earlier app was dark unless the person chose otherwise (theme-context.tsx); this one
    // follows the system.
    if (async.keys.isNotEmpty() && COLOR_MODE !in async.keys) putChoice(COLOR_MODE, "dark")

    // The earlier app reopened that computer's chat only when it launched signed out; an account
    // whose session couldn't be read was signed in, and signs in again instead.
    val last = async.values[P2P_LAST]?.trim().orEmpty()
    val hadHostedSession = hostedSession || expo.lost.contains(RN_SESSION_TOKEN)
    if (async.values[P2P_PAIRED] == "1" && last.isNotEmpty() && !hadHostedSession && computers) putPlain(PHONE_COMPUTER, last)
    // An upgrade never sees the first-run onboarding (js/onboarding-gate.ts).
    if (onboardingSeen || sessions > 0 || lostSessions > 0 || computers) putChoice(ONBOARDING, "done")

    // Unsent messages to Stella, for js/legacy-import.ts. A staged copy already there is this
    // migration's own from a run that stopped before its mark: it stays as it is.
    if (outbox.length() > 0) {
      plan.staged = plain.getString(STAGED_OUTBOX_KEY, null) ?: JSONObject()
        .put("version", 1)
        .put("scope", activeScope)
        .put("cloud", outbox.toString())
        .toString()
      plan.plain[STAGED_OUTBOX_KEY] = plan.staged!!
    }

    // The unsent list: what this app has, then what this run found that isn't there or handled.
    val merged = JSONArray()
    val ids = ArrayList<String>()
    plain.getString(UNSENT_KEY, null)?.let { raw ->
      runCatching { JSONArray(raw) }.getOrNull()?.let { have ->
        for (i in 0 until have.length()) have.optJSONObject(i)?.let { item ->
          merged.put(item)
          ids += item.optString("id")
        }
      }
    }
    var added = 0
    for (item in unsent.sortedBy { it.optLong("createdAt") }) {
      val id = item.getString("id")
      if (id in ids || id in handled) continue
      merged.put(item)
      ids += id
      added += 1
    }
    if (added > 0) {
      plan.unsent = merged
      plan.unsentIds = ids
    }

    plan.result = JSONObject()
      .put("version", 2)
      .put("from", "react-native")
      .put("at", System.currentTimeMillis())
      .put("sessions", sessions)
      .put("signInAgain", lostSessions > 0)
      .put("deviceLink", computers)
      .put("outbox", outbox.length())
      .put("unsent", unsent.size)
      .put("views", views)
      .put("kept", JSONArray(plan.kept.distinct()))
    // The sign-in-again note stays once cleared (js/migration.ts) unless this run lost a session.
    plain.getString(RESULT_KEY, null)?.let { raw ->
      val before = runCatching { JSONObject(raw) }.getOrNull()
      if (before?.optBoolean("signInAgain") == false && before.has("sessions") && lostSessions == 0) plan.result.put("signInAgain", false)
    }
    plan.plain[RESULT_KEY] = plan.result.toString()
    return plan
  }

  /**
   * The cloud chat's (or CarPlay's) outbox records (desktop-chat-outbox-state.ts), as they are, for
   * js/legacy-import.ts. False when they can't be read: the key stays.
   */
  private fun cloudOutbox(raw: String, out: JSONArray): Boolean {
    val records = runCatching { JSONArray(raw) }.getOrNull() ?: return false
    for (i in 0 until records.length()) if (records.optJSONObject(i) == null) return false
    for (i in 0 until records.length()) out.put(records.getJSONObject(i))
    return true
  }

  /** A paired computer's outbox (lib/p2p/computer-chat.ts `OutboxItem[]`). */
  private fun p2pOutbox(raw: String, computerId: String, folder: File, plan: Plan, out: MutableList<JSONObject>): Boolean {
    val items = runCatching { JSONArray(raw) }.getOrNull() ?: return false
    for (i in 0 until items.length()) {
      val o = items.optJSONObject(i) ?: return false
      val requestId = o.optString("requestId")
      if (requestId.isEmpty()) return false
      val id = "computer:$computerId:$requestId"
      val attachments = JSONArray()
      o.optJSONArray("attachments")?.let { list ->
        for (j in 0 until list.length()) {
          val a = list.optJSONObject(j) ?: continue
          attachments.put(attachment(id, j, a.optString("name"), a.optString("kind"), a.optString("uri"), folder, plan))
        }
      }
      val item = JSONObject().put("id", id).put("to", "computer").put("computerId", computerId).put("text", o.optString("text")).put("createdAt", o.optLong("createdAt")).put("attachments", attachments)
      o.optString("failed").takeIf { it.isNotEmpty() }?.let { item.put("failed", it) }
      out += item
    }
    return true
  }

  /**
   * One picked file of an unsent message: copied into `files/legacy-unsent/picked/<uuid>/<name>`
   * (the folder shape the phone's attachment store discards once sent), at a place fixed by the
   * message and its position, so a later run lands on the same copy. A file that's gone keeps its name.
   */
  private fun attachment(itemId: String, index: Int, name: String, kind: String, uri: String?, folder: File, plan: Plan): JSONObject {
    val source = uri?.takeIf { it.startsWith("file://") || it.startsWith("/") }?.let { File(android.net.Uri.parse(it).path ?: it.removePrefix("file://")) }
    val safeName = (name.ifBlank { source?.name ?: "file" }).replace('/', '_').take(120)
    val out = JSONObject().put("name", safeName).put("kind", if (kind == "image") "image" else "file")
    if (source != null && source.isFile && source.length() in 1..MAX_ATTACHMENT_BYTES) {
      val dest = File(File(File(folder, "picked"), UUID.nameUUIDFromBytes("$itemId/$index".toByteArray()).toString()), safeName)
      plan.copies[source] = dest
      out.put("path", dest.path)
    }
    return out
  }

  /** The React Native app's `{mode, deviceId, setAt}` as the shared execution-target store keeps it. */
  private fun executionTarget(raw: String): String? = try {
    val o = JSONObject(raw)
    when (o.optString("mode")) {
      "cloud" -> JSONObject().put("mode", "cloud").toString()
      "device" -> o.optString("deviceId").trim().ifEmpty { null }?.let { JSONObject().put("mode", "device").put("deviceId", it).toString() }
      else -> null
    }
  } catch (_: Throwable) {
    null
  }

  /**
   * `readable`: name → value. `lost`: items no one can decrypt again. `locked`: items this can't
   * read but something might (another scheme, needing the person's authentication); they stay.
   * `stored`: name → the preference keys holding it (a current and a pre-2024 item can share one).
   */
  private class ExpoValues(val readable: Map<String, String>, val lost: List<String>, val locked: List<String>, val stored: Map<String, List<String>>)

  private fun readExpo(prefs: SharedPreferences): ExpoValues {
    val entries = prefs.all
    if (entries.isEmpty()) return ExpoValues(emptyMap(), emptyList(), emptyList(), emptyMap())
    val store = try {
      KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    } catch (e: Throwable) {
      throw Retry("the KeyStore didn't open: ${e.javaClass.simpleName}")
    }
    val readable = HashMap<String, String>()
    val lost = ArrayList<String>()
    val locked = ArrayList<String>()
    val stored = HashMap<String, MutableList<String>>()
    // Items written since expo-secure-store 13 first; a bare name is only read when no current one has it.
    val names = entries.keys.sortedBy { if (it.startsWith("$EXPO_SERVICE-")) 0 else 1 }
    for (prefKey in names) {
      val raw = entries[prefKey] as? String
      val item = raw?.let { runCatching { JSONObject(it) }.getOrNull() }
      if (item == null) {
        // Not an item this store writes: it stays.
        locked += prefKey
        stored.getOrPut(prefKey) { ArrayList() } += prefKey
        continue
      }
      val current = prefKey.startsWith("$EXPO_SERVICE-") && item.optBoolean("usesKeystoreSuffix", false)
      val name = if (current) prefKey.removePrefix("$EXPO_SERVICE-") else prefKey
      stored.getOrPut(name) { ArrayList() } += prefKey
      if (readable.containsKey(name)) continue
      if (item.optString("scheme") != "aes" || item.optBoolean("requireAuthentication", false)) {
        locked += name
        continue
      }
      val alias = if (current) "$EXPO_CIPHER:${item.optString("keystoreAlias", EXPO_SERVICE)}:keystoreUnauthenticated" else "$EXPO_CIPHER:$EXPO_SERVICE"
      val key = try {
        (store.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.secretKey
      } catch (e: Throwable) {
        throw Retry("the KeyStore didn't give its key: ${e.javaClass.simpleName}")
      }
      if (key == null) {
        lost += name
        continue
      }
      try {
        val cipher = Cipher.getInstance(EXPO_CIPHER)
        val tlen = item.getInt("tlen")
        if (tlen < 96) throw AEADBadTagException("short tag")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(tlen, Base64.decode(item.getString("iv"), Base64.DEFAULT)))
        readable[name] = String(cipher.doFinal(Base64.decode(item.getString("ct"), Base64.DEFAULT)), Charsets.UTF_8)
      } catch (e: javax.crypto.BadPaddingException) {
        lost += name
      } catch (e: android.security.keystore.KeyPermanentlyInvalidatedException) {
        lost += name
      } catch (e: org.json.JSONException) {
        lost += name
      } catch (e: Throwable) {
        throw Retry("an item didn't decrypt: ${e.javaClass.simpleName}")
      }
    }
    return ExpoValues(readable, lost.filter { !readable.containsKey(it) }, locked.filter { !readable.containsKey(it) }, stored)
  }

  private class AsyncRows(val keys: List<String>, val values: Map<String, String>)

  /** Which values are read: what moves, or decides something. The rest are only listed. */
  private fun wanted(key: String) =
    key in APPEARANCE || key == P2P_CHATS || key == LOCALE || key == ONBOARDING_SEEN || key == P2P_PAIRED || key == P2P_LAST ||
      key in CLOUD_OUTBOXES || key.startsWith(P2P_OUTBOX) ||
      key.startsWith(VIEWS_SYNCED_V2) || key.startsWith(VIEWS_SYNCED_V1) || key.startsWith(VIEWS_LOCAL_V1)

  /** Every key, and the values that matter. Any failure is a Retry: a database that won't read is never taken for an empty one. */
  private fun readAsyncStorage(db: File): AsyncRows {
    if (!db.isFile) return AsyncRows(emptyList(), emptyMap())
    try {
      SQLiteDatabase.openDatabase(db.path, null, SQLiteDatabase.OPEN_READONLY).use { d ->
        val hasTable = d.rawQuery("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalystLocalStorage'", null).use { it.moveToFirst() }
        if (!hasTable) return AsyncRows(emptyList(), emptyMap())
        val keys = ArrayList<String>()
        d.rawQuery("SELECT key FROM catalystLocalStorage", null).use { c -> while (c.moveToNext()) c.getString(0)?.let(keys::add) }
        val values = HashMap<String, String>()
        for (key in keys) if (wanted(key)) readValue(d, key)?.let { values[key] = it }
        return AsyncRows(keys, values)
      }
    } catch (e: Retry) {
      throw e
    } catch (e: Throwable) {
      throw Retry("the earlier app's AsyncStorage didn't read: ${e.javaClass.simpleName} ${e.message}")
    }
  }

  /**
   * One value, in pieces. Counted in characters as SQLite counts them (code points), read as text
   * whatever its storage class.
   */
  private fun readValue(d: SQLiteDatabase, key: String): String? {
    val length = d.rawQuery("SELECT length(CAST(value AS TEXT)) FROM catalystLocalStorage WHERE key = ?", arrayOf(key)).use { c ->
      if (!c.moveToFirst() || c.isNull(0)) return null
      c.getLong(0)
    }
    val out = StringBuilder(length.toInt().coerceAtMost(CHUNK_CHARS))
    var at = 1L
    while (at <= length) {
      d.rawQuery("SELECT substr(CAST(value AS TEXT), $at, $CHUNK_CHARS) FROM catalystLocalStorage WHERE key = ?", arrayOf(key)).use { c ->
        if (!c.moveToFirst()) throw Retry("a value went missing while it was read")
        out.append(c.getString(0) ?: "")
      }
      at += CHUNK_CHARS
    }
    if (out.codePointCount(0, out.length).toLong() != length) throw Retry("a value read short")
    return out.toString()
  }

  // ---------------------------------------------------------------- write and read back

  private fun write(plan: Plan, plain: SharedPreferences) {
    for ((from, to) in plan.copies) {
      if (to.isFile && to.length() == from.length() && sha256(to).contentEquals(sha256(from))) continue
      to.parentFile?.mkdirs()
      val part = File(to.parentFile, "${to.name}.part")
      try {
        from.copyTo(part, overwrite = true)
      } catch (e: Throwable) {
        part.delete()
        throw Retry("a picked file didn't copy: ${e.javaClass.simpleName}")
      }
      if (!part.renameTo(to)) throw Retry("a picked file didn't move into place")
    }
    for ((file, text) in plan.files) {
      file.parentFile?.mkdirs()
      val part = File(file.parentFile, "${file.name}.part")
      try {
        part.writeText(text)
      } catch (e: Throwable) {
        part.delete()
        throw Retry("a view's storage didn't write: ${e.javaClass.simpleName}")
      }
      if (!part.renameTo(file)) throw Retry("a view's storage didn't move into place")
    }
    val link = plan.deviceLink
    val linkTo = plan.deviceLinkTo
    if (link != null && linkTo != null) {
      val part = File(linkTo.parentFile, "${linkTo.name}.migrating")
      part.deleteRecursively()
      try {
        if (!link.copyRecursively(part, overwrite = true)) throw Retry("the device link didn't copy")
      } catch (e: Retry) {
        part.deleteRecursively()
        throw e
      } catch (e: Throwable) {
        part.deleteRecursively()
        throw Retry("the device link didn't copy: ${e.javaClass.simpleName}")
      }
      linkTo.deleteRecursively()
      if (!part.renameTo(linkTo)) {
        part.deleteRecursively()
        throw Retry("the device link didn't move into place")
      }
    }
    for ((key, value) in plan.secure) {
      if (!SecureValues.set(key, value)) throw Retry("the secure store refused a write")
      plan.wroteSecure += key
    }
    val edit = plain.edit()
    for ((key, value) in plan.plain) {
      edit.putString(key, value)
      plan.wrotePlain += key
    }
    plan.unsent?.let { edit.putString(UNSENT_KEY, it.toString()) }
    if (!edit.commit()) throw Retry("the app's storage refused a write")
  }

  /** Every copy read back from where it went (the secure store decrypted from disk, files from disk) and compared. */
  private fun verify(plan: Plan, plain: SharedPreferences) {
    for ((key, value) in plan.plain) if (plain.getString(key, null) != value) throw Retry("$key didn't read back")
    for ((key, value) in plan.secure) if (SecureValues.readStored(key) != value) throw Retry("a secure item didn't read back")
    for ((from, to) in plan.copies) {
      if (!to.isFile || to.length() != from.length() || !sha256(to).contentEquals(sha256(from))) throw Retry("a picked file didn't read back")
    }
    for ((file, text) in plan.files) if (!file.isFile || file.readText() != text) throw Retry("a view's storage didn't read back")
    val link = plan.deviceLink
    val linkTo = plan.deviceLinkTo
    if (link != null && linkTo != null && !sameTree(link, linkTo)) throw Retry("the device link didn't read back")
    if (plan.unsent != null) {
      val back = plain.getString(UNSENT_KEY, null)?.let { runCatching { JSONArray(it) }.getOrNull() } ?: throw Retry("the unsent messages didn't read back")
      val ids = (0 until back.length()).mapNotNull { back.optJSONObject(it)?.optString("id") }.toSet()
      if (!ids.containsAll(plan.unsentIds)) throw Retry("an unsent message didn't read back")
    }
  }

  // ---------------------------------------------------------------- clean up

  /** Removes only what was copied and read back, or settled; returns what it couldn't remove (the next launch tries again). */
  private fun cleanUp(context: Context, src: Sources, plan: Plan): List<String> {
    val left = ArrayList<String>()
    // Secure store: the settled items; the file and its KeyStore keys once nothing else is in it.
    if (plan.expoSettled.isNotEmpty()) {
      val edit = src.expo.edit()
      for (key in plan.expoSettled) edit.remove(key)
      if (!edit.commit()) left += "secure items"
    }
    if (src.expo.all.isEmpty()) {
      context.deleteSharedPreferences(EXPO_PREFS)
      try {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        for (alias in EXPO_ALIASES) if (store.containsAlias(alias)) store.deleteEntry(alias)
      } catch (e: Throwable) {
        left += "the earlier app's KeyStore keys"
      }
    }
    // AsyncStorage: the settled keys; the database once nothing else is in it.
    if (src.rkStorage.isFile) {
      try {
        var remaining = 0L
        SQLiteDatabase.openDatabase(src.rkStorage.path, null, SQLiteDatabase.OPEN_READWRITE).use { d ->
          val hasTable = d.rawQuery("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalystLocalStorage'", null).use { it.moveToFirst() }
          if (hasTable) {
            d.beginTransaction()
            try {
              for (key in plan.asyncSettled) d.delete("catalystLocalStorage", "key = ?", arrayOf(key))
              d.setTransactionSuccessful()
            } finally {
              d.endTransaction()
            }
            remaining = d.rawQuery("SELECT count(*) FROM catalystLocalStorage", null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0L }
          }
        }
        if (remaining == 0L && !context.deleteDatabase("RKStorage")) left += "RKStorage"
      } catch (e: Throwable) {
        left += "AsyncStorage keys (${e.javaClass.simpleName})"
      }
    }
    if (plan.deviceLinkSettled && src.p2p.exists() && !src.p2p.deleteRecursively()) left += "the earlier device link"
    for (file in src.sqliteCaches) if (file.exists() && !file.delete()) left += file.name
    return left
  }

  /** A run that couldn't finish says so beside the result, without losing an earlier result. */
  private fun notePending(plain: SharedPreferences, reason: String) {
    val before = plain.getString(RESULT_KEY, null)?.let { runCatching { JSONObject(it) }.getOrNull() } ?: JSONObject().put("version", 2).put("from", "react-native")
    plain.edit().putString(RESULT_KEY, before.put("pending", true).put("pendingReason", reason.take(200)).put("pendingAt", System.currentTimeMillis()).toString()).commit()
  }

  // ---------------------------------------------------------------- helpers

  private fun sha256(file: File): ByteArray {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val n = input.read(buffer)
        if (n < 0) break
        digest.update(buffer, 0, n)
      }
    }
    return digest.digest()
  }

  /** Same files with the same bytes under both folders. */
  private fun sameTree(a: File, b: File): Boolean {
    if (!b.isDirectory) return false
    val left = a.walkTopDown().filter { it.isFile }.associateBy { it.relativeTo(a).path }
    val right = b.walkTopDown().filter { it.isFile }.associateBy { it.relativeTo(b).path }
    if (left.keys != right.keys) return false
    return left.all { (path, file) -> val other = right.getValue(path); file.length() == other.length() && sha256(file).contentEquals(sha256(other)) }
  }

  /** JavaScript's `encodeURIComponent`, which names the phone's view storage files. */
  private fun encodeUriComponent(s: String): String {
    val hex = "0123456789ABCDEF"
    val out = StringBuilder()
    for (byte in s.toByteArray(Charsets.UTF_8)) {
      val c = byte.toInt() and 0xff
      val ch = c.toChar()
      if (ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || "-_.!~*'()".indexOf(ch) >= 0) out.append(ch)
      else out.append('%').append(hex[c shr 4]).append(hex[c and 15])
    }
    return out.toString()
  }
}
