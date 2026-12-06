package com.stella.rune

import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.StaticLayout
import android.text.TextWatcher
import android.util.TypedValue
import android.view.ActionMode
import android.view.Gravity
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.view.ContentInfoCompat
import androidx.core.view.OnReceiveContentListener
import androidx.core.view.ViewCompat
import androidx.core.view.inputmethod.EditorInfoCompat
import androidx.core.view.inputmethod.InputConnectionCompat
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max

/**
 * Stella's text fields on Android are the platform's own: an `EditText` (multi-line for the
 * composer, single-line with autofill hints and secure entry for forms) placed over the box
 * Rune lays out and paints for the `<input>` element. Rune draws the box (fill, border, glass);
 * the text, cursor, selection handles, magnifier, autocorrect, IME, voice typing and autofill
 * are Android's. Engine messages: field / place / hideField / fieldGone / setText / select /
 * focusField / blurField (engine/src/mobile/native.rs), as ios/StellaRune/NativeFields.swift.
 */
@SuppressLint("StaticFieldLeak")
object NativeFields {
  var container: FrameLayout? = null
  /** The view focus goes back to when a field is blurred, so no other field takes it. */
  var focusSink: View? = null
  /**
   * When a finger last lifted (seconds, `System.nanoTime` base). The keyboard comes up only for
   * what the person just did: a focus request without a tap just before it leaves it down.
   */
  var lastTouchEnd = 0.0

  private class Field(val n: Int, val view: StellaEditText) {
    var look: JSONObject = JSONObject()
    var lastHeight = -1f
    /** The text's scroll offset (dp) as last reported, which Rune's stand-in for the field follows. */
    var lastScroll = 0f
    var applying = false
    var multiline = false
    var secure = false
    var placed = FloatArray(4) { -1f }
    var lastCursorTint = 0
    var lastCursorH = -1
    var text: String
      get() = view.text?.toString() ?: ""
      set(v) {
        view.setText(v)
      }
  }

  /**
   * An EditText that reports selection changes (the platform has no listener for them) and, for a
   * field that takes them (the composer), pictures and files pasted, dropped or sent by the
   * keyboard: from Android 12 the platform routes them all to the receive-content listener; on 11,
   * the clipboard's Paste and the keyboard's content go there here, as AppCompatEditText does.
   */
  class StellaEditText(context: Context) : EditText(context) {
    var onSelection: ((Int, Int) -> Unit)? = null
    /** The text scrolled (px): a field taller than its box. */
    var onScroll: ((Int) -> Unit)? = null

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
      super.onScrollChanged(l, t, oldl, oldt)
      if (t != oldt) onScroll?.invoke(t)
    }

    /**
     * The field's Paste / Select all bar while it shows. Android takes it down when the text
     * changes; a paste of pictures only changes none, so it's closed here (`closeTextActions`).
     */
    private var textActions: ActionMode? = null

    init {
      val keepsMode = object : ActionMode.Callback {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean { textActions = mode; return true }
        override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false
        override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
        override fun onDestroyActionMode(mode: ActionMode) { if (textActions === mode) textActions = null }
      }
      customSelectionActionModeCallback = keepsMode
      customInsertionActionModeCallback = keepsMode
    }

    fun closeTextActions() {
      textActions?.finish()
    }

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
      super.onSelectionChanged(selStart, selEnd)
      onSelection?.invoke(selStart, selEnd)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
      val ic = super.onCreateInputConnection(outAttrs) ?: return null
      if (Build.VERSION.SDK_INT >= 31) return ic
      val types = ViewCompat.getOnReceiveContentMimeTypes(this) ?: return ic
      EditorInfoCompat.setContentMimeTypes(outAttrs, types)
      return InputConnectionCompat.createWrapper(this, ic, outAttrs)
    }

    override fun onTextContextMenuItem(id: Int): Boolean {
      if (Build.VERSION.SDK_INT < 31 && (id == android.R.id.paste || id == android.R.id.pasteAsPlainText) && ViewCompat.getOnReceiveContentMimeTypes(this) != null) {
        val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip
        if (clip != null && (0 until clip.itemCount).any { clip.getItemAt(it).uri != null }) {
          ViewCompat.performReceiveContent(this, ContentInfoCompat.Builder(clip, ContentInfoCompat.SOURCE_CLIPBOARD).build())
          return true
        }
      }
      return super.onTextContextMenuItem(id)
    }
  }

  /** What a field that takes files is offered by the keyboard and the clipboard beyond text. */
  private val PASTED_FILE_TYPES = arrayOf("image/*", "video/*", "audio/*", "application/*")

  /**
   * Pictures and files pasted into a field that takes them are staged as the add button's picks
   * are and handed to it as a paste, which attaches them as picked ones; text goes in as typed.
   */
  private fun pasteListener(f: Field) = OnReceiveContentListener { view, payload ->
    val split = payload.partition { it.uri != null }
    val files = split.first ?: return@OnReceiveContentListener payload
    if (split.second == null) (view as? StellaEditText)?.closeTextActions()
    val clip = files.clip
    val uris = (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
    Pickers.stage(uris) { staged, failed ->
      if (staged.isNotEmpty()) send(f.n, JSONObject().put("e", "paste").put("files", JSONArray(staged)).put("text", ""))
      if (failed > 0) container?.context?.let { Toast.makeText(it, if (failed == 1) "A pasted file couldn't be read, so it wasn't added." else "$failed pasted files couldn't be read, so they weren't added.", Toast.LENGTH_LONG).show() }
    }
    split.second
  }

  private val fields = HashMap<Int, Field>()
  private val density get() = container?.resources?.displayMetrics?.density ?: 1f

  /** The EditText showing field `n`, if it shows. */
  fun view(n: Int): View? = fields[n]?.view?.takeIf { it.visibility == View.VISIBLE }

  fun handle(m: JSONObject) {
    val t = m.optString("t")
    val n = m.optInt("n", 0)
    if (container == null) return handleParked(t, n, m)
    when (t) {
      "field" -> configure(n, m)
      "place" -> {
        val f = fields[n] ?: return
        val r = m.optJSONArray("rect") ?: return
        if (r.length() != 4) return
        place(f, FloatArray(4) { r.optDouble(it, 0.0).toFloat() })
      }
      "hideField" -> {
        // Covered by something Rune draws (a page, a drawer, a dialog): out of sight, and done editing.
        val f = fields[n] ?: return
        if (f.view.hasFocus()) blur()
        f.view.visibility = View.INVISIBLE
      }
      "fieldGone" -> {
        val f = fields.remove(n) ?: return
        if (f.view.hasFocus()) blur()
        container?.removeView(f.view)
      }
      "setText" -> {
        val f = fields[n] ?: return
        val v = m.optString("value", "")
        if (f.text != v) {
          f.applying = true
          f.text = v
          f.view.setSelection(f.view.text.length)
          f.applying = false
          reportHeight(f)
        }
      }
      "select" -> {
        val f = fields[n] ?: return
        val a = m.optInt("start", 0)
        val b = m.optInt("end", a)
        select(f, a, b)
      }
      "focusField" -> {
        val f = fields[n] ?: return
        if (System.nanoTime() / 1e9 - lastTouchEnd >= 1.5) return
        focus(f)
      }
      "blurField" -> blur()
    }
  }

  /** A field while no activity is there to show it: what the engine last said about it. */
  private class Parked(var look: JSONObject, var text: String, var selStart: Int, var selEnd: Int, var shown: Boolean, var placed: FloatArray)
  private val parked = LinkedHashMap<Int, Parked>()

  /**
   * The activity's root the fields sit in. A recreated activity brings a new one: each field the
   * engine still has is made again in it (same look, text, place and visibility), since an
   * EditText belongs to the activity it was made in.
   */
  fun attach(root: FrameLayout) {
    container?.let { if (it !== root) detach(it) }
    container = root
    focusSink = root
    val waiting = parked.entries.toList()
    parked.clear()
    for ((n, p) in waiting) {
      val look = JSONObject(p.look.toString()).put("value", p.text)
      look.remove("autoFocus")
      configure(n, look)
      val g = fields[n] ?: continue
      g.look = p.look
      if (p.placed[2] >= 0) place(g, p.placed)
      if (!p.shown) g.view.visibility = View.INVISIBLE
      if (p.selStart >= 0) select(g, p.selStart, if (p.selEnd >= 0) p.selEnd else p.selStart)
    }
  }

  /**
   * The activity whose root this is was destroyed: its fields leave it, kept as the engine
   * described them until the next activity attaches, so nothing here holds the old one.
   */
  fun detach(root: FrameLayout) {
    if (container !== root) return
    blur()
    for (f in fields.values) {
      parked[f.n] = Parked(f.look, f.text, f.view.selectionStart, f.view.selectionEnd, f.view.visibility == View.VISIBLE, f.placed)
      root.removeView(f.view)
    }
    fields.clear()
    container = null
    focusSink = null
  }

  /** Engine messages for a field while no activity shows it. */
  private fun handleParked(t: String, n: Int, m: JSONObject) {
    when (t) {
      "field" -> {
        val p = parked[n]
        if (p == null) parked[n] = Parked(m, m.optString("value", ""), -1, -1, false, FloatArray(4) { -1f })
        else {
          p.look = m
          if (m.has("value")) p.text = m.optString("value")
        }
      }
      "place" -> {
        val p = parked[n] ?: return
        val r = m.optJSONArray("rect") ?: return
        if (r.length() != 4) return
        p.placed = FloatArray(4) { r.optDouble(it, 0.0).toFloat() }
        p.shown = true
      }
      "hideField" -> parked[n]?.shown = false
      "fieldGone" -> parked.remove(n)
      "setText" -> parked[n]?.let {
        it.text = m.optString("value", "")
        it.selStart = it.text.length
        it.selEnd = it.text.length
      }
      "select" -> parked[n]?.let {
        it.selStart = m.optInt("start", 0)
        it.selEnd = m.optInt("end", it.selStart)
      }
    }
  }

  /** Every field leaves (the JS starts again: `app.reload`). */
  fun removeAll() {
    parked.clear()
    blur()
    for (f in fields.values) container?.removeView(f.view)
    fields.clear()
  }

  fun tapOutside() {
    blur()
  }

  private fun focus(f: Field) {
    f.view.requestFocus()
    val imm = f.view.context.getSystemService(InputMethodManager::class.java)
    imm?.showSoftInput(f.view, InputMethodManager.SHOW_IMPLICIT)
  }

  private fun blur() {
    val focused = fields.values.firstOrNull { it.view.hasFocus() } ?: return
    val imm = focused.view.context.getSystemService(InputMethodManager::class.java)
    imm?.hideSoftInputFromWindow(focused.view.windowToken, 0)
    focused.view.clearFocus()
    focusSink?.requestFocus()
  }

  /**
   * Fields move by layout (margins), not `translationX/Y`: a translated EditText over the
   * SurfaceView stopped drawing once it had moved (its text and hint vanished from the window).
   */
  private fun place(f: Field, rect: FloatArray) {
    val d = density
    val v = f.view
    if (!rect.contentEquals(f.placed)) {
      val lp = (v.layoutParams as? FrameLayout.LayoutParams) ?: FrameLayout.LayoutParams(0, 0)
      val w = Math.round(rect[2] * d)
      val h = Math.round(rect[3] * d)
      val x = Math.round(rect[0] * d)
      val y = Math.round(rect[1] * d)
      if (lp.width != w || lp.height != h || lp.leftMargin != x || lp.topMargin != y) {
        lp.width = w
        lp.height = h
        lp.leftMargin = x
        lp.topMargin = y
        lp.gravity = Gravity.TOP or Gravity.START
        v.layoutParams = lp
      }
      val sizeChanged = rect[2] != f.placed[2]
      f.placed = rect
      if (sizeChanged) reportHeight(f)
    }
    if (v.visibility != View.VISIBLE) {
      v.visibility = View.VISIBLE
      // Shown again over the SurfaceView (after `hideField`, or placed while hidden): an EditText
      // made visible in the same pass as a relayout sometimes kept its old, empty drawing, losing
      // the placeholder until the next keystroke. Draw it once more after it has laid out.
      v.post { v.invalidate() }
    }
    if (App.traceNative) v.post { AppLog.write("debug", "field ${f.n}: ${v.width}x${v.height} at ${v.x},${v.y} scroll ${v.scrollX},${v.scrollY} lines ${v.layout?.lineCount} layoutH ${v.layout?.height} alpha ${v.alpha} shown ${v.isShown}") }
  }

  // MARK: configuration

  private fun color(v: Any?): Int? {
    var s = v as? String ?: return null
    if (s.startsWith("#")) s = s.substring(1)
    val n = s.toLongOrNull(16) ?: return null
    return when (s.length) {
      6 -> Color.argb(255, ((n shr 16) and 0xff).toInt(), ((n shr 8) and 0xff).toInt(), (n and 0xff).toInt())
      8 -> Color.argb((n and 0xff).toInt(), ((n shr 24) and 0xff).toInt(), ((n shr 16) and 0xff).toInt(), ((n shr 8) and 0xff).toInt())
      else -> null
    }
  }

  private fun pads(m: JSONObject): FloatArray {
    val a = m.optJSONArray("pad") ?: return FloatArray(4)
    return FloatArray(4) { a.optDouble(it, 0.0).toFloat() }
  }

  private fun configure(n: Int, m: JSONObject) {
    val ctx = container?.context ?: return
    val multiline = m.optBoolean("multiline", false)
    val secure = m.optBoolean("secure", false)
    var f = fields[n]
    if (f != null && (f.multiline != (multiline && !secure) || f.secure != secure)) {
      container?.removeView(f.view)
      fields.remove(n)
      f = null
    }
    val field = f ?: run {
      val et = StellaEditText(ctx)
      et.background = null
      et.defaultFocusHighlightEnabled = false
      et.isVerticalScrollBarEnabled = false
      et.isHorizontalScrollBarEnabled = false
      et.includeFontPadding = false
      et.visibility = View.INVISIBLE
      val made = Field(n, et)
      made.multiline = multiline && !secure
      made.secure = secure
      fields[n] = made
      // Rune's stand-in for the field (drawn while something covers it) is laid out from the top,
      // so it shifts by the text's scroll to show the lines this view shows, where it shows them.
      et.onScroll = { px ->
        val y = maxOf(0f, px / density)
        if (kotlin.math.abs(y - made.lastScroll) >= 0.25f) {
          made.lastScroll = y
          send(n, JSONObject().put("e", "scroll").put("y", y.toDouble()))
        }
      }
      container?.addView(et, FrameLayout.LayoutParams(0, 0))
      if (m.has("value")) {
        made.applying = true
        made.text = m.optString("value")
        made.applying = false
      }
      wire(made)
      made
    }
    field.look = m
    val d = density
    val et = field.view
    val size = m.optDouble("size", 16.0).toFloat()
    val weight = m.optDouble("weight", 400.0).toInt()
    et.setTextSize(TypedValue.COMPLEX_UNIT_DIP, size)
    et.typeface = AppFonts.typeface(m.optString("family", "").ifEmpty { null }, weight)
    val fg = color(m.opt("color")) ?: if (App.dark) Color.WHITE else Color.BLACK
    et.setTextColor(fg)
    val lineHeight = m.optDouble("lineHeight", 0.0).toFloat()
    // The unit form is Android 14's; before it, the same height in pixels (minSdk is 30).
    if (lineHeight > 0) {
      if (Build.VERSION.SDK_INT >= 34) et.setLineHeight(TypedValue.COMPLEX_UNIT_DIP, lineHeight) else et.lineHeight = Math.round(lineHeight * d)
    }
    val tracking = m.optDouble("tracking", 0.0).toFloat()
    et.letterSpacing = if (size > 0) tracking / size else 0f
    val pad = pads(m)
    et.setPadding(Math.round(pad[3] * d), Math.round(pad[0] * d), Math.round(pad[1] * d), Math.round(pad[2] * d))
    val tint = color(m.opt("caret")) ?: App.accent
    if (Build.VERSION.SDK_INT >= 29) {
      val cursorH = Math.round(size * 1.2f * d)
      if (field.lastCursorTint != tint || field.lastCursorH != cursorH) {
        field.lastCursorTint = tint
        field.lastCursorH = cursorH
        et.textCursorDrawable = GradientDrawable().apply {
          setColor(tint)
          setSize(Math.round(2 * d), cursorH)
        }
      }
    }
    et.highlightColor = (tint and 0x00ffffff) or 0x55000000
    et.hint = m.optString("placeholder", "").ifEmpty { null }
    et.setHintTextColor(color(m.opt("placeholderColor")) ?: ((fg and 0x00ffffff) or 0x80000000.toInt()))
    val readOnly = m.optBoolean("readOnly", false)
    val spellcheck = if (m.has("spellcheck")) m.optBoolean("spellcheck", true) else true
    if (field.multiline) {
      var type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
      type = type or if (spellcheck) InputType.TYPE_TEXT_FLAG_AUTO_CORRECT else InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
      if (et.inputType != type) et.inputType = type
      et.isSingleLine = false
      et.gravity = Gravity.TOP or Gravity.START
      et.imeOptions = EditorInfo.IME_FLAG_NO_ENTER_ACTION
    } else {
      val hint = "${m.optString("id")} ${m.optString("label")} ${m.optString("placeholder")}".lowercase()
      var type = InputType.TYPE_CLASS_TEXT
      var autofill: String? = null
      when {
        secure -> {
          type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
          autofill = View.AUTOFILL_HINT_PASSWORD
        }
        hint.contains("email") || hint.contains("@") -> {
          type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
          autofill = View.AUTOFILL_HINT_EMAIL_ADDRESS
        }
        // A computer's pairing code: letters and digits, typed as shown (`K7M-49PX`).
        hint.contains("pairing") -> type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        hint.contains("code") -> {
          type = InputType.TYPE_CLASS_NUMBER
          autofill = "smsOTPCode"
        }
        !spellcheck -> type = type or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
      }
      if (et.inputType != type) et.inputType = type
      et.isSingleLine = true
      et.gravity = Gravity.CENTER_VERTICAL or Gravity.START
      if (autofill != null) {
        et.setAutofillHints(autofill)
        et.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_YES
      } else {
        et.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_AUTO
      }
      et.imeOptions = if (m.optBoolean("submit", false)) EditorInfo.IME_ACTION_GO else EditorInfo.IME_ACTION_DONE
    }
    et.isEnabled = !readOnly
    val takesFiles = m.optBoolean("pasteFiles", false) && !field.secure
    if (takesFiles != (ViewCompat.getOnReceiveContentMimeTypes(et) != null)) {
      if (takesFiles) ViewCompat.setOnReceiveContentListener(et, PASTED_FILE_TYPES, pasteListener(field))
      else ViewCompat.setOnReceiveContentListener(et, null, null)
    }
    et.textDirection = if (m.optString("dir") == "rtl") View.TEXT_DIRECTION_RTL else View.TEXT_DIRECTION_FIRST_STRONG
    reportHeight(field)
    if (m.optBoolean("autoFocus", false) && !et.hasFocus()) {
      et.post { focus(field) }
    }
  }

  private fun wire(f: Field) {
    val et = f.view
    et.addTextChangedListener(object : TextWatcher {
      override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
      override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
      override fun afterTextChanged(s: Editable?) {
        reportInput(f)
      }
    })
    et.onSelection = { a, b ->
      if (!f.applying && fields[f.n] === f) send(f.n, JSONObject().put("e", "selection").put("start", a).put("end", b))
    }
    et.setOnFocusChangeListener { _, has ->
      send(f.n, JSONObject().put("e", "focus").put("focused", has))
    }
    et.setOnEditorActionListener { _, action, ev ->
      if (f.multiline) return@setOnEditorActionListener false
      val enter = action == EditorInfo.IME_ACTION_GO || action == EditorInfo.IME_ACTION_DONE || action == EditorInfo.IME_ACTION_SEND ||
        (ev != null && ev.keyCode == KeyEvent.KEYCODE_ENTER && ev.action == KeyEvent.ACTION_DOWN)
      if (!enter) return@setOnEditorActionListener false
      val len = f.text.length
      val mods = JSONObject().put("mod", false).put("shift", false).put("alt", false).put("ctrl", false).put("meta", false)
      send(f.n, JSONObject().put("e", "key").put("key", "Enter").put("chord", "Enter").put("mods", mods).put("value", f.text).put("start", len).put("end", len).put("length", len))
      if (f.look.optBoolean("submit", false)) {
        send(f.n, JSONObject().put("e", "submit"))
        return@setOnEditorActionListener true
      }
      // A field with nothing to submit (a search field) puts the keyboard away on its Done key,
      // as a single-line TextInput does (blurOnSubmit): the system's own Done does that.
      action != EditorInfo.IME_ACTION_DONE
    }
  }

  /** A growing field's box follows its text: the text height (without the box's padding), in dp. */
  private fun reportHeight(f: Field) {
    if (!f.multiline) return
    val d = density
    val et = f.view
    val pad = pads(f.look)
    val widthPx = if (f.placed[2] > 0) f.placed[2] * d else 300 * d
    val inner = max(1, (widthPx - (pad[1] + pad[3]) * d).toInt())
    val lh = f.look.optDouble("lineHeight", 20.0).toFloat()
    val text = f.text
    var h = lh
    if (text.isNotEmpty()) {
      val layout = StaticLayout.Builder.obtain(text, 0, text.length, et.paint, inner)
        .setIncludePad(false)
        .setLineSpacing(et.lineSpacingExtra, et.lineSpacingMultiplier)
        .build()
      h = max(lh, ceil(layout.lineCount * lh))
    }
    if (abs(h - f.lastHeight) > 0.25f) {
      f.lastHeight = h
      send(f.n, JSONObject().put("e", "height").put("height", h.toDouble()))
    }
  }

  private fun select(f: Field, a: Int, b: Int) {
    val len = f.view.text.length
    f.applying = true
    f.view.setSelection(a.coerceIn(0, len), b.coerceIn(0, len))
    f.applying = false
  }

  private fun send(n: Int, v: JSONObject) {
    Engine.nativeFieldEvent(n, v.toString().toByteArray(Charsets.UTF_8))
    App.rune?.wake()
  }

  private fun reportInput(f: Field) {
    if (f.applying || fields[f.n] !== f) return
    val v = f.view
    send(f.n, JSONObject().put("e", "input").put("value", f.text).put("start", v.selectionStart).put("end", v.selectionEnd))
    reportHeight(f)
  }

  /** The focused field (the debug driver types into it). */
  fun focused(): EditText? = fields.values.firstOrNull { it.view.hasFocus() }?.view

  /** The field under a point in dp, if any is shown there (the debug driver's taps). */
  fun fieldAt(x: Float, y: Float): EditText? = fields.values.firstOrNull {
    it.view.visibility == View.VISIBLE && x >= it.placed[0] && y >= it.placed[1] && x <= it.placed[0] + it.placed[2] && y <= it.placed[1] + it.placed[3]
  }?.view

  fun focusView(et: EditText) {
    fields.values.firstOrNull { it.view === et }?.let { focus(it) }
  }

  @Suppress("unused")
  private fun JSONArray.floats(): FloatArray = FloatArray(length()) { optDouble(it, 0.0).toFloat() }
}

/** The app's bundled faces (resources/fonts), for native text fields to use Stella's font too. */
object AppFonts {
  var sans: String? = "Manrope"
  private val files = HashMap<String, java.io.File>()
  private val cache = HashMap<String, Typeface>()
  @Volatile private var readyLatch: java.util.concurrent.CountDownLatch? = null

  fun registerAsync(dir: java.io.File) {
    val latch = java.util.concurrent.CountDownLatch(1)
    readyLatch = latch
    val t = Thread({
      try {
        register(dir)
      } finally {
        latch.countDown()
      }
    }, "stella-fonts")
    t.isDaemon = true
    t.start()
  }

  fun register(dir: java.io.File) {
    val list = dir.listFiles() ?: return
    synchronized(files) {
      for (f in list) {
        if (!f.name.endsWith(".ttf") && !f.name.endsWith(".otf")) continue
        // "ibm-plex-mono-bold.ttf" → "ibmplexmono" (bold), as a family name "IBM Plex Mono" keys.
        var stem = f.nameWithoutExtension.lowercase()
        val suffix = listOf("-bold", "-medium", "-semibold", "-regular").firstOrNull { stem.endsWith(it) }
        if (suffix != null) stem = stem.removeSuffix(suffix)
        val fam = key(stem)
        if (suffix == null || suffix == "-regular") files[fam] = f else files.putIfAbsent(fam, f)
      }
    }
  }

  private fun key(name: String) = name.lowercase().filter { it in 'a'..'z' }

  fun typeface(family: String?, weight: Int): Typeface {
    readyLatch?.let { try { it.await() } catch (_: InterruptedException) {} }
    val fam = key((family ?: sans ?: "").split(',').first())
    val key = "$fam/$weight"
    cache[key]?.let { return it }
    val file = synchronized(files) { files[fam] ?: files[key(sans ?: "")] }
    val tf = if (file != null) {
      try {
        Typeface.Builder(file).setFontVariationSettings("'wght' $weight").setWeight(weight.coerceIn(1, 1000)).build()
      } catch (_: Throwable) {
        Typeface.create(Typeface.DEFAULT, weight.coerceIn(1, 1000), false)
      }
    } else {
      Typeface.create(Typeface.DEFAULT, weight.coerceIn(1, 1000), false)
    }
    cache[key] = tf
    return tf
  }
}
