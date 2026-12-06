package com.stella.rune

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey

/**
 * V8's code cache for the app's script (JSRuntime.start): bytecode V8 runs in place of compiling
 * the source. V8 itself only checks that a cache came from this V8 for a script of the same
 * length, and the cache lives in the app's cache folder, which a bundle's file bridge reaches. So a
 * cache is used only under a seal this app made when it compiled exactly the script it now runs: an
 * HMAC under an AndroidKeyStore key (which no JS reaches) over the script's SHA-256, this binary's
 * version code and the cache's own SHA-256. One without a matching seal (an older build's, a damaged
 * or replaced one) is deleted and the script compiled from its source; with no keystore, no cache.
 */
object CodeCache {
  private const val ALIAS = "stella-v8-code-cache-seal"
  private var key: SecretKey? = null

  /** The cache sealed for the script with SHA-256 `sourceSha` at `file`, or null (deleting one that isn't). */
  fun read(file: File, sourceSha: String): ByteArray? {
    if (!file.exists()) return null
    val seal = sealOf(file)
    val data = try { file.readBytes() } catch (_: Throwable) { null }
    val expected = data?.takeIf { it.isNotEmpty() }?.let { mac(sourceSha, it) }
    val actual = try { if (seal.isFile) seal.readBytes() else null } catch (_: Throwable) { null }
    if (expected != null && actual != null && MessageDigest.isEqual(expected, actual)) return data
    if (expected != null || data == null || data.isEmpty()) {
      AppLog.write("warn", "V8 code cache ${file.name.take(12)} has no seal for this script; compiling from source")
      drop(file)
    }
    return null
  }

  /** Keeps `data`, made by compiling the script with SHA-256 `sourceSha`, as the only cache, with its seal. */
  fun write(file: File, sourceSha: String, data: ByteArray) {
    try {
      val tag = mac(sourceSha, data) ?: return
      val dir = file.parentFile ?: return
      dir.mkdirs()
      val seal = sealOf(file)
      dir.listFiles()?.forEach { f -> if (f.name != file.name && f.name != seal.name) f.delete() }
      // The seal goes last: a reader between the two finds a cache without its seal and compiles.
      seal.delete()
      val tmp = File(dir, "${file.name}.tmp")
      tmp.writeBytes(data)
      if (!tmp.renameTo(file)) return
      val sealTmp = File(dir, "${seal.name}.tmp")
      sealTmp.writeBytes(tag)
      sealTmp.renameTo(seal)
    } catch (_: Throwable) {}
  }

  fun drop(file: File) {
    try { file.delete() } catch (_: Throwable) {}
    try { sealOf(file).delete() } catch (_: Throwable) {}
  }

  fun sha256Hex(data: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(data))

  private fun sealOf(file: File) = File(file.parentFile, "${file.name}.seal")

  @Synchronized private fun mac(sourceSha: String, data: ByteArray): ByteArray? = try {
    val k = key ?: run {
      val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      (ks.getKey(ALIAS, null) as? SecretKey) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN).build())
      }.generateKey()
    }.also { key = it }
    val message = "stella-v8-code-cache-v1\u0000$sourceSha\u0000${BuildConfig.VERSION_CODE}\u0000${sha256Hex(data)}"
    Mac.getInstance("HmacSHA256").apply { init(k) }.doFinal(message.toByteArray(Charsets.UTF_8))
  } catch (e: Throwable) {
    AppLog.write("warn", "V8 code cache: the keystore seal isn't available (${e.message}); compiling from source")
    null
  }

  private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
}