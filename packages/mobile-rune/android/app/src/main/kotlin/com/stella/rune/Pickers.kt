package com.stella.rune

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * What only the app can answer about files and the clipboard, as ios/StellaRune/Pickers.swift:
 * - `dialog.openFile {multi, filters?, source?}` (the composer's add button, a view's
 *   `stella.pickFile`): the phone's camera app, the photo picker or the system file picker, each
 *   pick copied into its own folder under `files/picked/` (pictures made small enough to send,
 *   `PickedImages`), in the order picked; the paths are the reply.
 * - `file.saveAs {path, name, type}` (a view's `saveFile`): the system's Create Document screen,
 *   the file written to where the person chose and closed before the reply `{name, uri}`; `null`
 *   when they cancel.
 * - `media.imagePreview {path, longEdge, quality}`: a view's picture of a picked image.
 * - the clipboard reads.
 *
 * Each system screen answers the request that opened it: one is open at a time, and a request
 * that comes while it is open is told the picker is busy. The result contracts belong to the
 * activity on screen (`register`), and leave with it (`detach`); a result that arrives in an
 * activity recreated meanwhile still reaches its request.
 */
object Pickers {
  private const val MAX_PHOTOS = 10
  /** How long a pick waits in `files/picked/` for its message to be sent or the pick removed. */
  private const val STAGED_DAYS = 14L
  private val main = Handler(Looper.getMainLooper())
  private lateinit var appContext: Context

  private enum class Kind { CAMERA, PHOTO, PHOTOS, DOCUMENT, DOCUMENTS, SAVE }
  /**
   * A request from TS waiting on a system screen: `rid` for engine commands, `id` for phone
   * requests. `shot`: where the camera app writes the photo it takes.
   */
  private class Pending(val kind: Kind, val rid: Long?, val id: Any?, val save: JSONObject? = null, val shot: File? = null)

  private class Launchers(
    val owner: ComponentActivity,
    val camera: ActivityResultLauncher<Uri>,
    val photo: ActivityResultLauncher<PickVisualMediaRequest>,
    val photos: ActivityResultLauncher<PickVisualMediaRequest>,
    val document: ActivityResultLauncher<Array<String>>,
    val documents: ActivityResultLauncher<Array<String>>,
    val save: ActivityResultLauncher<Pair<String, String>>,
  )

  private var launchers: Launchers? = null
  /** The request whose system screen is open; its result is its own. */
  private var open: Pending? = null
  /** The request whose "Take Photo, Photo Library or Files" choice is showing, with that dialog. */
  private var choosing: Pair<Long?, AlertDialog>? = null

  /** `ACTION_CREATE_DOCUMENT` for a suggested name and type (`CreateDocument` fixes the type when made). */
  private class CreateDocument : ActivityResultContract<Pair<String, String>, Uri?>() {
    override fun createIntent(context: Context, input: Pair<String, String>): Intent =
      Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(input.second).putExtra(Intent.EXTRA_TITLE, input.first)
    override fun parseResult(resultCode: Int, intent: Intent?): Uri? = if (resultCode == Activity.RESULT_OK) intent?.data else null
  }

  fun init(c: Context) {
    appContext = c.applicationContext
    thread(name = "stella-picks-prune", priority = Thread.MIN_PRIORITY) { prune() }
    // A photo the camera app was taking when the app last went away: its request went with it.
    thread(name = "stella-capture-prune", priority = Thread.MIN_PRIORITY) { File(appContext.filesDir, "capture").deleteRecursively() }
  }

  /** The result contracts of the activity now on screen (its `onCreate`). */
  fun register(a: ComponentActivity) {
    launchers = Launchers(
      owner = a,
      camera = a.registerForActivityResult(ActivityResultContracts.TakePicture()) { ok -> taken(ok) },
      photo = a.registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri -> picked(Kind.PHOTO, listOfNotNull(uri)) },
      photos = a.registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_PHOTOS)) { uris -> picked(Kind.PHOTOS, uris) },
      document = a.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> picked(Kind.DOCUMENT, listOfNotNull(uri)) },
      documents = a.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> picked(Kind.DOCUMENTS, uris) },
      save = a.registerForActivityResult(CreateDocument()) { uri -> saved(uri) },
    )
  }

  /** The activity is gone (`onDestroy`): nothing here keeps it. A screen still open answers the next one's contracts. */
  fun detach(a: ComponentActivity) {
    if (launchers?.owner === a) launchers = null
    val c = choosing
    if (c != null && c.second.ownerActivity === a) {
      choosing = null
      reply(c.first, null)
    }
  }

  /** `{t:"reply", rid, ok, value|error}` straight to TS, as the engine's own replies. */
  fun reply(rid: Long?, value: Any?, ok: Boolean = true) {
    rid ?: return
    val obj = JSONObject().put("t", "reply").put("rid", rid).put("ok", ok).put(if (ok) "value" else "error", value ?: JSONObject.NULL)
    App.js?.deliver(obj.toString())
  }

  /** `{t:"phone.reply", id, ok, value|error, code?}` for a phone request (ui/native/app.ts). */
  private fun answer(id: Any?, value: Any?, error: String? = null, code: String? = null) {
    if (id == null) return
    val obj = JSONObject().put("t", "phone.reply").put("id", id).put("ok", error == null)
    if (error == null) obj.put("value", value ?: JSONObject.NULL) else obj.put("error", error).put("code", code ?: JSONObject.NULL)
    App.js?.deliver(obj.toString())
  }

  /** Handles the commands only the app can answer; false for any other. */
  fun handle(m: JSONObject): Boolean {
    val rid = if (m.has("rid") && !m.isNull("rid")) m.optLong("rid") else null
    val id = if (m.has("id") && !m.isNull("id")) m.get("id") else null
    return when (m.optString("cmd")) {
      "clipboard.readText" -> {
        reply(rid, clipboard().text)
        true
      }
      "clipboard.read" -> {
        val c = clipboard()
        val formats = JSONArray()
        if (c.text.isNotEmpty()) formats.put("text/plain")
        if (c.html != null) formats.put("text/html")
        reply(rid, JSONObject().put("text", c.text).put("html", c.html ?: JSONObject.NULL).put("files", JSONArray()).put("image", JSONObject.NULL).put("formats", formats))
        true
      }
      "dialog.openFile" -> {
        openFile(rid, m.optBoolean("multi", false), m.optString("source").ifEmpty { null }, types(m.optJSONArray("filters")))
        true
      }
      "file.saveAs" -> {
        saveAs(id, m)
        true
      }
      "media.imagePreview" -> {
        imagePreview(id, m)
        true
      }
      else -> false
    }
  }

  private class Clip(val text: String, val html: String?)

  private fun clipboard(): Clip {
    val clip = appContext.getSystemService(ClipboardManager::class.java)?.primaryClip ?: return Clip("", null)
    if (clip.itemCount == 0) return Clip("", null)
    val item = clip.getItemAt(0)
    val html = if (clip.description.hasMimeType(ClipDescription.MIMETYPE_TEXT_HTML)) item.htmlText else null
    return Clip(item.coerceToText(appContext)?.toString() ?: "", html)
  }

  /** Puts text (and its HTML, when given) on the clipboard. */
  fun write(text: String, html: String?) {
    val clip = if (html.isNullOrEmpty()) ClipData.newPlainText("Stella", text) else ClipData.newHtmlText("Stella", text, html)
    appContext.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
  }

  // MARK: picking

  /** The MIME types a dialog's `filters` (`[{name, extensions}]`, desktop-style) stand for; null for any file. */
  private fun types(filters: JSONArray?): List<String>? {
    filters ?: return null
    val map = MimeTypeMap.getSingleton()
    val out = LinkedHashSet<String>()
    for (i in 0 until filters.length()) {
      val exts = filters.optJSONObject(i)?.optJSONArray("extensions") ?: continue
      for (j in 0 until exts.length()) {
        val ext = exts.optString(j).lowercase().trimStart('.')
        if (ext == "*" || ext.isEmpty()) return null
        map.getMimeTypeFromExtension(ext)?.let { out.add(it) }
      }
    }
    return out.toList().ifEmpty { null }
  }

  private fun openFile(rid: Long?, multi: Boolean, source: String?, types: List<String>?) {
    val l = launchers
    if (l == null || l.owner.isFinishing || l.owner.isDestroyed) return reply(rid, null)
    if (open != null) return reply(rid, "Another picker is open.", ok = false)
    choosing?.let { (before, dialog) ->
      choosing = null
      dialog.dismiss()
      reply(before, null)
    }
    val images = types?.any { it.startsWith("image/") } ?: true
    val videos = types?.any { it.startsWith("video/") } ?: true
    val onlyMedia = types != null && types.all { it.startsWith("image/") || it.startsWith("video/") }
    val media = when {
      images && videos -> ActivityResultContracts.PickVisualMedia.ImageAndVideo
      images -> ActivityResultContracts.PickVisualMedia.ImageOnly
      else -> ActivityResultContracts.PickVisualMedia.VideoOnly
    }
    fun photos() = launch(if (multi) Kind.PHOTOS else Kind.PHOTO, rid) {
      val request = PickVisualMediaRequest.Builder().setMediaType(media).build()
      if (multi) l.photos.launch(request) else l.photo.launch(request)
    }
    fun files() = launch(if (multi) Kind.DOCUMENTS else Kind.DOCUMENT, rid) {
      val mimes = types?.toTypedArray() ?: arrayOf("*/*")
      if (multi) l.documents.launch(mimes) else l.document.launch(mimes)
    }
    when {
      source == "camera" -> return camera(l, rid)
      source == "photos" || (onlyMedia && source != "files") -> return photos()
      source == "files" || !(images || videos) -> return files()
    }
    // As iOS's sheet: Take Photo when pictures are allowed and the phone has a camera app.
    val choices = ArrayList<Pair<String, () -> Unit>>()
    if (images && canTakePhoto()) choices.add("Take Photo" to { camera(l, rid) })
    choices.add("Photo Library" to { photos() })
    choices.add("Choose Files" to { files() })
    var chosen = false
    val dialog = AlertDialog.Builder(l.owner, if (App.uiDark) android.R.style.Theme_DeviceDefault_Dialog_Alert else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert)
      .setItems(choices.map { it.first }.toTypedArray()) { _, which ->
        chosen = true
        if (choosing?.first == rid) choosing = null
        choices[which].second()
      }
      .setNegativeButton(android.R.string.cancel, null)
      .create()
    dialog.setOwnerActivity(l.owner)
    dialog.setOnDismissListener {
      if (!chosen && choosing?.second === dialog) {
        choosing = null
        reply(rid, null)
      }
    }
    choosing = rid to dialog
    dialog.show()
  }

  private fun launch(kind: Kind, rid: Long?, shot: File? = null, start: () -> Unit) {
    val p = Pending(kind, rid, null, shot = shot)
    open = p
    try {
      start()
    } catch (e: Throwable) {
      AppLog.write("warn", "picker didn't open: ${e.message}")
      if (open === p) open = null
      shot?.parentFile?.deleteRecursively()
      reply(rid, null)
    }
  }

  // MARK: camera

  /** Whether the phone has a camera and an app that takes a photo for another (the manifest's `<queries>` lets this see it). */
  private fun canTakePhoto(): Boolean {
    val pm = appContext.packageManager
    return pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) &&
      Intent(MediaStore.ACTION_IMAGE_CAPTURE).resolveActivity(pm) != null
  }

  /**
   * A photo taken with the phone's own camera app (as iOS's UIImagePickerController camera): the
   * app writes the full-size photo to a file of ours it is lent for that one shot (a
   * `content://` URI of the FileProvider's `capture/` folder, write access to that URI alone,
   * but declaring CAMERA for calls means ACTION_IMAGE_CAPTURE now needs its grant too).
   * Without a camera, nothing is picked and a short note
   * says why.
   */
  private fun camera(l: Launchers, rid: Long?) {
    if (!canTakePhoto()) {
      Toast.makeText(l.owner, "No camera on this phone", Toast.LENGTH_SHORT).show()
      return reply(rid, null)
    }
    CallCameraPermission.ensure { ok ->
      if (ok && launchers === l && open == null) take(l, rid) else reply(rid, null)
    }
  }

  private fun take(l: Launchers, rid: Long?) {
    val dir = File(appContext.filesDir, "capture/${UUID.randomUUID()}").also { it.mkdirs() }
    val shot = File(dir, "photo.jpg")
    val uri = try {
      FileProvider.getUriForFile(appContext, "${appContext.packageName}.files", shot)
    } catch (e: Throwable) {
      AppLog.write("warn", "camera file not shareable: ${e.message}")
      dir.deleteRecursively()
      return reply(rid, null)
    }
    launch(Kind.CAMERA, rid, shot) { l.camera.launch(uri) }
  }

  /**
   * The camera app's answer for the request that opened it. A photo taken is staged like a pick
   * (its own folder under `picked/`, named as a camera names one) and always made again by
   * `PickedImages`, as iOS's camera path does: upright from its EXIF orientation, within the
   * limits, with no location or camera details. Cancelled, or a camera app that wrote nothing:
   * nothing is picked.
   */
  private fun taken(ok: Boolean) {
    val p = open?.takeIf { it.kind == Kind.CAMERA } ?: return
    open = null
    val shot = p.shot ?: return reply(p.rid, null)
    if (!ok || !shot.isFile || shot.length() == 0L) {
      shot.parentFile?.deleteRecursively()
      return reply(p.rid, null)
    }
    thread(name = "stella-camera") {
      val dir = File(appContext.filesDir, "picked/${UUID.randomUUID()}").also { it.mkdirs() }
      val base = "IMG_" + java.text.SimpleDateFormat("yyyyMMdd_HHmmss", java.util.Locale.US).format(java.util.Date())
      val out = try {
        val full = File(dir, "$base.jpg")
        if (!shot.renameTo(full)) shot.copyTo(full, overwrite = true)
        PickedImages.fit(full, base, remake = true) ?: full
      } catch (e: Throwable) {
        AppLog.write("warn", "photo not kept: ${e.message}")
        dir.deleteRecursively()
        null
      }
      shot.parentFile?.deleteRecursively()
      main.post { reply(p.rid, out?.let { JSONArray().put(it.path) }) }
    }
  }

  /** A picker's result, for the request that opened it (none: a result from before this process). */
  private fun picked(kind: Kind, uris: List<Uri>) {
    val p = open?.takeIf { it.kind == kind } ?: return
    open = null
    if (uris.isEmpty()) return reply(p.rid, null)
    stage(uris) { out, _ -> reply(p.rid, if (out.isEmpty()) null else JSONArray(out)) }
  }

  /**
   * Copies each item (a pick, or a picture or file pasted into the composer) into a folder of its
   * own under `picked`, as picks are kept; `done` gets their paths in order, and how many couldn't
   * be read, on the main thread.
   */
  fun stage(uris: List<Uri>, done: (List<String>, Int) -> Unit) {
    thread(name = "stella-picks") {
      val out = ArrayList<String>()
      var failed = 0
      for (uri in uris) {
        // Each pick in a folder of its own: two picks of the same name both arrive.
        val dir = File(appContext.filesDir, "picked/${UUID.randomUUID()}").also { it.mkdirs() }
        try {
          out.add(copyOne(uri, dir).path)
        } catch (e: Throwable) {
          failed += 1
          dir.deleteRecursively()
          AppLog.write("warn", "pick $uri not copied: ${e.message}")
        }
      }
      main.post { done(out, failed) }
    }
  }

  /** Picks waiting longer than `STAGED_DAYS` (their message never went, the app was gone). */
  private fun prune() {
    val cutoff = System.currentTimeMillis() - STAGED_DAYS * 24 * 3600 * 1000
    File(appContext.filesDir, "picked").listFiles()?.forEach { if (it.lastModified() < cutoff) it.deleteRecursively() }
    // Picks before they moved out of the cache folder (the system may clear it while a send waits).
    File(appContext.cacheDir, "picked").deleteRecursively()
  }

  private fun copyOne(uri: Uri, dir: File): File {
    val cr = appContext.contentResolver
    val type = cr.getType(uri) ?: ""
    var name = cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) c.getString(0) else null
    }?.replace('/', '_')?.ifBlank { null } ?: UUID.randomUUID().toString()
    // The photo picker names a pick by its media id ("19.png"): name it as a camera would.
    if (uri.authority == "media" && uri.path.orEmpty().contains("picker")) {
      val ext = name.substringAfterLast('.', "").ifEmpty { null }
      val stamp = java.text.SimpleDateFormat("yyyyMMdd_HHmmss", java.util.Locale.US).format(java.util.Date())
      name = (if (type.startsWith("video/")) "VID_" else "IMG_") + stamp + (ext?.let { ".$it" } ?: "")
    }
    if (!name.contains('.')) {
      MimeTypeMap.getSingleton().getExtensionFromMimeType(type)?.let { name += ".$it" }
    }
    val dest = File(dir, name)
    (cr.openInputStream(uri) ?: error("unreadable")).use { input -> dest.outputStream().use { input.copyTo(it) } }
    // Pictures made small enough to send (`PickedImages`, as iOS does): one within the limits
    // stays as it is; a bigger one, HEIC or AVIF becomes a JPEG (a PNG with see-through parts).
    // Videos and other files are sent as they are.
    if (PickedImages.isImage(type)) {
      PickedImages.fit(dest, name.substringBeforeLast('.'))?.let { return it }
    }
    return dest
  }

  // MARK: saving

  private fun saveAs(id: Any?, m: JSONObject) {
    val l = launchers
    val path = m.optString("path")
    if (path.isEmpty() || !File(path).isFile) return answer(id, null, "No file to save.")
    if (l == null || l.owner.isFinishing || l.owner.isDestroyed) return answer(id, null, "Stella isn't on screen.", "unavailable")
    if (open != null) return answer(id, null, "Another picker is open.", "busy")
    val name = m.optString("name").ifEmpty { File(path).name }
    val type = m.optString("type").ifEmpty { null }
      ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
      ?: "application/octet-stream"
    val p = Pending(Kind.SAVE, null, id, m)
    open = p
    try {
      l.save.launch(name to type)
    } catch (e: Throwable) {
      if (open === p) open = null
      answer(id, null, "The save screen didn't open.")
    }
  }

  /** Where the person chose to save: the bytes go there and the file is closed before the reply. */
  private fun saved(uri: Uri?) {
    val p = open?.takeIf { it.kind == Kind.SAVE } ?: return
    open = null
    if (uri == null) return answer(p.id, null)
    val from = File(p.save!!.optString("path"))
    thread(name = "stella-save") {
      val cr = appContext.contentResolver
      val error = try {
        (cr.openOutputStream(uri, "wt") ?: error("no output")).use { out ->
          from.inputStream().use { it.copyTo(out) }
          out.flush()
        }
        null
      } catch (e: Throwable) {
        AppLog.write("warn", "save to $uri failed: ${e.message}")
        try { DocumentsContract.deleteDocument(cr, uri) } catch (_: Throwable) {}
        e.message ?: "write failed"
      }
      val name = if (error == null) {
        try {
          cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
        } catch (_: Throwable) {
          null
        } ?: p.save.optString("name")
      } else null
      main.post {
        if (error != null) answer(p.id, null, "Couldn't save ${p.save.optString("name")}: $error")
        else answer(p.id, JSONObject().put("name", name).put("uri", uri.toString()))
      }
    }
  }

  // MARK: previews

  /** At most `longEdge` on its long side, upright; PNG when it has transparency (and stays small), else JPEG. */
  private fun imagePreview(id: Any?, m: JSONObject) {
    val path = m.optString("path")
    if (path.isEmpty()) return answer(id, null, "No picture to read.")
    val longEdge = m.optInt("longEdge", 1024).coerceIn(16, 4096)
    val quality = (m.optDouble("quality", 0.82).coerceIn(0.3, 1.0) * 100).roundToInt()
    thread(name = "stella-preview") {
      val reply = try {
        var fullW = 0
        var fullH = 0
        val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(File(path))) { d, info, _ ->
          fullW = info.size.width
          fullH = info.size.height
          val scale = minOf(1.0, longEdge.toDouble() / max(fullW, fullH))
          d.setTargetSize(max(1, (fullW * scale).roundToInt()), max(1, (fullH * scale).roundToInt()))
          d.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
        val bytes = ByteArrayOutputStream()
        var type = "image/jpeg"
        if (bitmap.hasAlpha()) {
          bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)
          type = "image/png"
        }
        if (!bitmap.hasAlpha() || bytes.size() > 480 * 1024) {
          bytes.reset()
          type = "image/jpeg"
          val opaque = if (bitmap.hasAlpha()) Bitmap.createBitmap(bitmap.width, bitmap.height, Bitmap.Config.ARGB_8888).also {
            Canvas(it).apply { drawColor(Color.WHITE); drawBitmap(bitmap, 0f, 0f, null) }
          } else bitmap
          opaque.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
          if (opaque !== bitmap) opaque.recycle()
        }
        val out = JSONObject().put("base64", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)).put("type", type)
          .put("width", bitmap.width).put("height", bitmap.height).put("fullWidth", fullW).put("fullHeight", fullH)
        bitmap.recycle()
        out
      } catch (e: Throwable) {
        null
      }
      main.post { if (reply != null) answer(id, reply) else answer(id, null, "This picture couldn't be read.", "none") }
    }
  }
}
