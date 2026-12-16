package com.stella.rune

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.FilterInputStream
import java.io.IOException
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/** One WebView's private media. The page knows only the opaque path, never the Drive URL. */
internal class WebDriveMedia {
  companion object {
    private const val HOST = "stella-view-media.invalid"
    private val tokenPattern = Regex("[0-9a-f]{48}")
    private val rangePattern = Regex("bytes=(?:[0-9]+-[0-9]*|-[0-9]+)")
    private val types = setOf(
      "image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp", "image/heic", "image/heif",
      "video/mp4", "video/webm", "video/quicktime", "video/ogg", "video/x-m4v", "video/3gpp",
      "audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav", "audio/x-wav",
      "audio/flac", "audio/opus", "audio/x-m4a",
    )
    // A dedicated client: no app interceptors, cookies, cache, credentials or redirects.
    private val client by lazy { OkHttpClient.Builder().followRedirects(false).build() }

    fun owns(url: Uri) = HOST.equals(url.host, ignoreCase = true)
  }

  private class Grant(val url: HttpUrl, val mime: String)
  private val grants = mutableMapOf<String, Grant>()
  private val active = mutableSetOf<Call>()

  @Synchronized fun grant(m: JSONObject) {
    val token = m.optString("token")
    if (token.isEmpty()) return clear()
    val mime = m.optString("mime").lowercase()
    if (!tokenPattern.matches(token) || mime !in types) return
    val url = m.optString("url").toHttpUrlOrNull() ?: return
    if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty()) return
    grants["https://$HOST/$token"] = Grant(url, mime)
  }

  @Synchronized fun clear() {
    grants.clear()
    for (call in active) call.cancel()
    active.clear()
  }

  private fun denied() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", mapOf("Cache-Control" to "no-store"), null)

  /** WebView's IO thread. No page headers except a single byte range go upstream; no upstream
   * metadata except lengths and ranges goes back. WebView owns and closes the streaming body. */
  fun intercept(request: WebResourceRequest): WebResourceResponse {
    if (request.isForMainFrame || request.method != "GET") return denied()
    val headers = request.requestHeaders.toSortedMap(String.CASE_INSENSITIVE_ORDER)
    if ("Origin" in headers) return denied()
    val range = headers["Range"]
    if (range != null && !rangePattern.matches(range)) return denied()
    val key = request.url.toString()
    val grant = synchronized(this) { grants[key] } ?: return denied()
    // WebView often omits Sec-Fetch-Dest here. Chromium's image loader asks for image/*;
    // audio/video use byte ranges. Reject documents, scripts and ordinary fetches either way.
    val dest = headers["Sec-Fetch-Dest"]
    val image = grant.mime.startsWith("image/")
    if (dest != null && dest != grant.mime.substringBefore('/')) return denied()
    if (image && headers["Accept"]?.startsWith("image/") != true) return denied()
    if (!image && range == null && dest == null) return denied()
    val upstream = Request.Builder().url(grant.url).header("Accept-Encoding", "identity")
    if (range != null) upstream.header("Range", range)
    val call = client.newCall(upstream.build())
    synchronized(this) {
      if (grants[key] !== grant) return denied()
      active.add(call)
    }
    fun release() { synchronized(this) { active.remove(call) } }
    try {
      val response = call.execute()
      val reason = when (response.code) {
        200 -> "OK"
        206 -> "Partial Content"
        else -> {
          response.close()
          release()
          return denied()
        }
      }
      val result = mutableMapOf(
        "Content-Type" to grant.mime,
        "Cache-Control" to "no-store",
        "X-Content-Type-Options" to "nosniff",
        "Content-Security-Policy" to "default-src 'none'; sandbox; frame-ancestors 'none'",
      )
      for (name in listOf("Content-Length", "Content-Range", "Accept-Ranges")) {
        response.header(name)?.let { result[name] = it }
      }
      val body = object : FilterInputStream(response.body.byteStream()) {
        override fun close() {
          try { super.close() } finally { release() }
        }
      }
      return WebResourceResponse(grant.mime, null, response.code, reason, result, body)
    } catch (_: IOException) {
      release()
      return denied()
    }
  }
}