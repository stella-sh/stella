package com.stella.rune

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.RectF
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebChromeClient
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject

/**
 * `<webview>` on Android, as ios/StellaRune/NativeWebViews.swift: a `WebView` placed over the box
 * Rune lays out for it, as text fields are (NativeFields). Rune keeps the box in layout and paints
 * its fill; the page scrolls and zooms on its own. A link to another page opens in a Custom Tab (or
 * with the system) rather than replacing the page. The page talks to its element as on the
 * desktop: what it posts through `window.__stellaBridge` (and its `preload` script, run before its
 * own) arrives as the element's `message`, and `webview.post` reaches it as a `message` event.
 *
 * What Rune paints over the page (a button laid on it) is cut out of the view (`webCuts`), so it
 * shows and takes its touches there. Engine messages: web / webPlace / webHide / webCuts / webGone
 * (engine/src/mobile/native.rs, webview.rs), webLoad / webEval (engine/src/mobile/commands.rs).
 *
 * The app's JS has no `navigator.userActivation` for a page, so each message carries `activated`:
 * whether the user's own tap or key in this page made it, as a browser's transient activation
 * (`PageView.activated`). Only the page's main frame is heard: an iframe it embeds is not the page.
 */
@SuppressLint("StaticFieldLeak", "SetJavaScriptEnabled")
object NativeWebViews {
  private var container: FrameLayout? = null
  private val main = Handler(Looper.getMainLooper())
  private val density get() = container?.resources?.displayMetrics?.density ?: 1f

  /** The desktop's PARENT_SHIM (desktop-rune/engine/src/webview.rs) over this app's JS interface. */
  private const val BRIDGE = """(() => {
  if (window.__stellaBridge || !window.StellaWebHost) return;
  const post = (data, targetOrigin) => window.StellaWebHost.postMessage(JSON.stringify({ data, targetOrigin: targetOrigin ?? "*" }));
  const host = { postMessage: post };
  window.__stellaBridge = { post, receive(data, origin) { window.dispatchEvent(new MessageEvent("message", { data, origin: origin ?? "stella://host" })); } };
  if (window.parent === window) {
    try { Object.defineProperty(window, "parent", { get: () => host, configurable: true }); } catch {}
    try { Object.defineProperty(window, "top", { get: () => host, configurable: true }); } catch {}
  }
})();"""

  /** How long a tap or key keeps a page activated, as Chromium's transient activation. */
  private const val ACTIVATION_MS = 5_000L

  /** Takes only the touches that land on the page itself: where Rune draws over it, the touch is Rune's. */
  private class PageView(context: android.content.Context, val n: Int) : WebView(context) {
    val media = WebDriveMedia()
    private val slop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    private var downX = 0f
    private var downY = 0f
    /** Whether the touch going on can still end as a tap (one finger, not moved past the slop). */
    private var tapping = false
    /** When the user last tapped the page or pressed a key in it (uptime ms), 0 for never. */
    private var lastInput = 0L

    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
      when (e.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          val h = App.host
          val d = resources.displayMetrics.density
          val host = parent as? View
          // The view beneath (Rune's) takes it instead.
          if (h != 0L && host != null && !Engine.nativeWebHit(h, n, (host.left + e.x) / d, (host.top + e.y) / d)) return false
          downX = e.x
          downY = e.y
          tapping = true
        }
        MotionEvent.ACTION_MOVE -> if (tapping && (Math.abs(e.x - downX) > slop || Math.abs(e.y - downY) > slop)) tapping = false
        MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> tapping = false
      }
      val handled = super.dispatchTouchEvent(e)
      // A real finger lifted from a tap (a scroll or pinch isn't one), as a browser counts it.
      if (e.actionMasked == MotionEvent.ACTION_UP && tapping) {
        tapping = false
        lastInput = SystemClock.uptimeMillis()
      }
      return handled
    }

    override fun dispatchKeyEvent(e: KeyEvent): Boolean {
      if (e.action == KeyEvent.ACTION_DOWN && !KeyEvent.isModifierKey(e.keyCode) && e.keyCode != KeyEvent.KEYCODE_ESCAPE && e.keyCode != KeyEvent.KEYCODE_BACK) {
        lastInput = SystemClock.uptimeMillis()
      }
      return super.dispatchKeyEvent(e)
    }

    /**
     * The keyboard types into the page through this connection, not as key events: what it sends
     * (text, a deletion, its Enter / Go action) is the user's input too.
     */
    override fun onCreateInputConnection(attrs: EditorInfo): InputConnection? {
      val inner = super.onCreateInputConnection(attrs) ?: return null
      return object : InputConnectionWrapper(inner, true) {
        private fun input() { lastInput = SystemClock.uptimeMillis() }
        override fun commitText(text: CharSequence?, pos: Int): Boolean { input(); return super.commitText(text, pos) }
        override fun setComposingText(text: CharSequence?, pos: Int): Boolean { input(); return super.setComposingText(text, pos) }
        override fun deleteSurroundingText(before: Int, after: Int): Boolean { input(); return super.deleteSurroundingText(before, after) }
        override fun performEditorAction(action: Int): Boolean { input(); return super.performEditorAction(action) }
        override fun sendKeyEvent(event: KeyEvent): Boolean {
          if (event.action == KeyEvent.ACTION_DOWN) input()
          return super.sendKeyEvent(event)
        }
      }
    }

    /** A new page starts with no input of the user's behind it. */
    fun forgetInput() { lastInput = 0L; tapping = false }

    /**
     * Whether what the page posts now comes from the user: a tap, a key or keyboard input in it in
     * the last [ACTIVATION_MS]. A keyboard merely being up for it is not: the page may keep a
     * field focused long after the user last touched it.
     */
    fun activated(): Boolean = lastInput != 0L && SystemClock.uptimeMillis() - lastInput <= ACTIVATION_MS
  }

  /**
   * The page's frame. WebView draws nothing under a clip that isn't one rectangle (a clipped-out
   * path, or a cleared hardware layer), so the page is clipped to the one band between what Rune
   * draws over its top and its bottom (the viewer's bars and the composer), and Rune's own view
   * (beneath every view of the window) shows outside it. An element Rune paints over the middle
   * of the page would stay under it: the phone's viewer has none.
   */
  private class PageFrame(context: android.content.Context) : FrameLayout(context) {
    /**
     * Whether the page shows. A hidden page stays VISIBLE to Android but draws nothing and takes no
     * touch: a WebView set INVISIBLE and back stopped drawing its page (only its background came back).
     */
    var shown = true
      set(value) {
        field = value
        alpha = if (value) 1f else 0f
      }

    override fun dispatchTouchEvent(e: MotionEvent): Boolean = shown && super.dispatchTouchEvent(e)

    var cuts: List<Pair<RectF, FloatArray>> = emptyList()
      set(value) {
        field = value
        clip()
      }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
      super.onSizeChanged(w, h, oldw, oldh)
      clip()
    }

    private fun clip() {
      if (cuts.isEmpty() || width == 0 || height == 0) {
        clipBounds = null
        return
      }
      val d = resources.displayMetrics.density
      val mid = height / 2f
      var top = 0f
      var bottom = height.toFloat()
      for ((r, _) in cuts) {
        if ((r.top + r.bottom) / 2 * d < mid) top = maxOf(top, r.bottom * d) else bottom = minOf(bottom, r.top * d)
      }
      clipBounds = android.graphics.Rect(0, Math.round(top), width, Math.round(maxOf(top, bottom)))
    }
  }

  private class Page(var view: PageView?, val frame: PageFrame) {
    /** What `web` last set on the view, for the one made again after its renderer ended. */
    var background = Color.TRANSPARENT
    var label: String? = null
    var url: String? = null
    var html: String? = null
    var preload: String? = null
    var scripts: List<ScriptHandler> = emptyList()
    var insetTop = 0f
    var insetBottom = 0f
    var placed = FloatArray(4) { -1f }
  }

  private val pages = HashMap<Int, Page>()
  /**
   * When a page's renderer ended lately, for `revive`'s crash-loop guard. The app's, not a page's:
   * its pages share one renderer, and a page loaded again can come back as another element.
   */
  private val ends = ArrayDeque<Long>()
  private const val MAX_ENDS = 3
  private const val ENDS_WINDOW_MS = 60_000L

  /** The activity's root the pages sit in, just above Rune's view and under the text fields. */
  fun attach(root: FrameLayout) {
    if (container !== root) container?.let { detach(it) }
    container = root
  }

  /** The activity whose root this is was destroyed: its pages go (a WebView belongs to its activity); the engine describes them again when they show. */
  fun detach(root: FrameLayout) {
    if (container !== root) return
    removeAll()
    container = null
  }

  /** Every page goes: the JS that opened them is being started again. */
  fun removeAll() {
    for (n in pages.keys.toList()) gone(n)
  }

  fun handle(m: JSONObject) {
    val t = m.optString("t")
    val n = m.optInt("n", 0)
    if (container == null) return
    when (t) {
      "web" -> configure(n, m)
      "webPlace" -> {
        val page = pages[n] ?: return
        val r = m.optJSONArray("rect") ?: return
        if (r.length() != 4) return
        place(page, FloatArray(4) { r.optDouble(it, 0.0).toFloat() })
        val back = !page.frame.shown
        page.frame.shown = true
        // Shown again (opened again), it's asked for; a move of one showing isn't.
        if (page.view == null) revive(n, page, reload = true, asked = back)
      }
      "webCuts" -> {
        val page = pages[n] ?: return
        val list = m.optJSONArray("cuts") ?: JSONArray()
        page.frame.cuts = (0 until list.length()).mapNotNull { i ->
          val c = list.optJSONArray(i) ?: return@mapNotNull null
          if (c.length() != 8) return@mapNotNull null
          val v = FloatArray(8) { c.optDouble(it, 0.0).toFloat() }
          RectF(v[0], v[1], v[0] + v[2], v[1] + v[3]) to floatArrayOf(v[4], v[5], v[6], v[7])
        }
      }
      "webDriveMedia" -> pages[n]?.view?.media?.grant(m)
      "webEval" -> pages[n]?.view?.evaluateJavascript(m.optString("js"), null)
      "webLoad" -> {
        val page = pages[n] ?: return
        page.html = null
        page.url = null
        if (page.view == null) revive(n, page, reload = false, asked = true)
        load(page, m)
      }
      "webHide" -> pages[n]?.frame?.shown = false
      "webGone" -> gone(n)
    }
  }

  private fun gone(n: Int) {
    val page = pages.remove(n) ?: return
    page.view?.let { view ->
      view.media.clear()
      view.stopLoading()
      view.webViewClient = WebViewClient()
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.removeWebMessageListener(view, "StellaWebHost")
      } else {
        view.removeJavascriptInterface("StellaWebHost")
      }
      page.frame.removeView(view)
      view.destroy()
    }
    container?.removeView(page.frame)
  }

  /**
   * The renderer behind `view` ended: it crashed, or the system took its memory back (a long Drive
   * report in the background). Android ends the app with it unless every WebView it served lets go
   * of it, so the view goes, and the page comes back in a new one: now if it shows, else when the
   * engine next places it. The engine sent its page once and doesn't again.
   */
  private fun rendererGone(n: Int, view: WebView, crashed: Boolean) {
    view.webViewClient = WebViewClient()
    (view.parent as? FrameLayout)?.removeView(view)
    view.destroy()
    val page = pages[n] ?: return
    if (page.view !== view) return
    AppLog.write("warn", "webview ${n}: its renderer ended (crash: ${crashed})")
    page.view = null
    // Its document-start scripts went with it; the new view adds them again.
    page.scripts = emptyList()
    // Every page it served hears of it: one renderer ending counts once.
    val now = SystemClock.uptimeMillis()
    if (ends.isEmpty() || now - ends.last() > 1_000L) ends.addLast(now)
    if (page.frame.shown) main.post { if (pages[n] === page && page.view == null) revive(n, page, reload = true) }
  }

  /**
   * A new view for a page whose renderer ended, as `web` described it, loading what it showed when
   * [reload]. Once renderers ended [MAX_ENDS] times in [ENDS_WINDOW_MS], a page stays empty until
   * it's [asked] for: given a page, or shown again after it was hidden.
   */
  private fun revive(n: Int, page: Page, reload: Boolean, asked: Boolean = false) {
    val root = container ?: return
    val now = SystemClock.uptimeMillis()
    while (ends.isNotEmpty() && now - ends.first() > ENDS_WINDOW_MS) ends.removeFirst()
    if (!asked && ends.size >= MAX_ENDS) return
    val view = newView(root, n)
    view.setBackgroundColor(page.background)
    view.contentDescription = page.label
    page.view = view
    page.frame.addView(view, 0, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    addScripts(page, view)
    val html = page.html
    val url = page.url
    page.html = null
    page.url = null
    if (!reload) return
    AppLog.write("info", "webview ${n}: loading its page again in a new view")
    when {
      html != null -> load(page, JSONObject().put("html", html))
      url != null -> load(page, JSONObject().put("url", url))
    }
  }

  private fun addScripts(page: Page, view: WebView) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    page.scripts = listOfNotNull(
      WebViewCompat.addDocumentStartJavaScript(view, BRIDGE, setOf("*")),
      page.preload?.let { WebViewCompat.addDocumentStartJavaScript(view, it, setOf("*")) },
    )
  }

  /** Placed by layout (margins), as NativeFields: in window points from the engine. */
  private fun place(page: Page, rect: FloatArray) {
    if (rect.contentEquals(page.placed)) return
    page.placed = rect
    val d = density
    val lp = (page.frame.layoutParams as? FrameLayout.LayoutParams) ?: FrameLayout.LayoutParams(0, 0)
    lp.width = Math.round(rect[2] * d)
    lp.height = Math.round(rect[3] * d)
    lp.leftMargin = Math.round(rect[0] * d)
    lp.topMargin = Math.round(rect[1] * d)
    page.frame.layoutParams = lp
  }

  private fun configure(n: Int, m: JSONObject) {
    val page = pages[n] ?: make(n) ?: return
    val transparent = m.optBoolean("transparent", false)
    // Before its first paint a page shows these, never the WebView's white: clear over Rune's own
    // box, or the box's fill, or the app's theme.
    page.background = if (transparent) Color.TRANSPARENT else (color(m.opt("fill")) ?: if (App.uiDark) Color.BLACK else Color.WHITE)
    page.label = m.optString("label").ifEmpty { null }
    val preload = if (m.has("preload") && !m.isNull("preload")) m.optString("preload") else null
    if (page.view == null) {
      page.preload = preload
      revive(n, page, reload = false, asked = true)
    }
    val view = page.view ?: return
    view.setBackgroundColor(page.background)
    view.contentDescription = page.label
    if (preload != page.preload) {
      page.preload = preload
      for (s in page.scripts) s.remove()
      page.scripts = emptyList()
      addScripts(page, view)
      // Scripts apply from the next load on.
      page.html = null
      page.url = null
    }
    load(page, m)
  }

  private fun load(page: Page, m: JSONObject) {
    val view = page.view ?: return
    val html = if (m.has("html") && !m.isNull("html")) m.optString("html") else null
    if (html != null) {
      if (html != page.html) {
        view.media.clear()
        page.html = html
        page.url = null
        // Without document-start scripts, the bridge and the preload lead the page itself.
        val lead = if (page.scripts.isEmpty()) "<script>" + BRIDGE + "\n" + (page.preload ?: "") + "</script>" else ""
        view.loadDataWithBaseURL("about:blank", lead + html, "text/html", "utf-8", null)
      }
    } else {
      val s = m.optString("url").ifEmpty { return }
      if (s == page.url || WebDriveMedia.owns(Uri.parse(s))) return
      view.media.clear()
      page.url = s
      page.html = null
      view.loadUrl(s)
    }
  }

  private fun make(n: Int): Page? {
    val root = container ?: return null
    val view = newView(root, n)
    val frame = PageFrame(root.context)
    frame.shown = false
    frame.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    val page = Page(view, frame)
    pages[n] = page
    // Just above Rune's view and under every text field, so a floating composer over the page
    // keeps its caret, text and touches on top.
    root.addView(frame, minOf(1, root.childCount), FrameLayout.LayoutParams(0, 0))
    return page
  }

  private fun newView(root: FrameLayout, n: Int): PageView {
    val view = PageView(root.context, n)
    view.settings.javaScriptEnabled = true
    view.settings.domStorageEnabled = true
    view.settings.mediaPlaybackRequiresUserGesture = false
    view.settings.builtInZoomControls = true
    view.settings.displayZoomControls = false
    view.settings.allowFileAccess = true
    view.isVerticalScrollBarEnabled = false
    view.isHorizontalScrollBarEnabled = false
    // The page's `StellaWebHost.postMessage(json)`. A message listener says which frame posted, so
    // only the page's own (main) frame is heard; a WebView too old for one gets the plain interface,
    // which every frame shares, so what comes through it is never taken as the user's.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.addWebMessageListener(view, "StellaWebHost", setOf("*")) { _, msg, _, isMainFrame, _ ->
        // Only text: reading `data` of an ArrayBuffer message throws, in the app's own callback.
        if (!isMainFrame || msg.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
        val body = try { msg.data } catch (_: Throwable) { null } ?: return@addWebMessageListener
        message(n, body, mainFrame = true)
      }
    } else {
      view.addJavascriptInterface(Host(n), "StellaWebHost")
    }
    view.webViewClient = Client(n, view.media)
    view.webChromeClient = object : WebChromeClient() {
      override fun onReceivedTitle(v: WebView, title: String?) {
        if (!title.isNullOrEmpty() && title != "about:blank") event(n, JSONObject().put("e", "title").put("title", title))
      }
    }
    return view
  }

  /** What the page posted through `window.__stellaBridge` (on a WebView thread), where no message listener is had. */
  private class Host(val n: Int) {
    @JavascriptInterface
    fun postMessage(body: String) {
      main.post { message(n, body, mainFrame = false) }
    }
  }

  private fun message(n: Int, body: String, mainFrame: Boolean) {
    val page = pages[n] ?: return
    val v = try { JSONObject(body) } catch (_: Throwable) { return }
    val payload = v.optJSONObject("data")
    when (payload?.optString("type")) {
      "stella:web-insets" -> {
        insets(page, payload.optDouble("top", 0.0).toFloat(), payload.optDouble("bottom", 0.0).toFloat())
        return
      }
      "stella:web-insets-bg" -> return
    }
    // Only what the page may say: its fields can't stand for the event's own (its node, its kind).
    val out = JSONObject().put("e", "message").put("data", v.opt("data") ?: JSONObject.NULL).put("targetOrigin", v.optString("targetOrigin", "*"))
    // A view whose renderer ended has no user input behind it, and the shared interface of an old
    // WebView can't say the main frame posted: not activated.
    out.put("activated", mainFrame && page.view?.activated() == true)
    event(n, out)
  }

  /**
   * The viewer's bars over the page (iOS sets the scroll view's content insets): the page's own
   * top and bottom padding, so it starts below the top bar and ends above the bottom one.
   */
  private fun insets(page: Page, top: Float, bottom: Float) {
    page.insetTop = top
    page.insetBottom = bottom
    if (top <= 0f && bottom <= 0f) return
    page.view?.evaluateJavascript(
      "(()=>{const r=document.documentElement;if(!r)return;r.style.setProperty('padding-top','${top}px','important');r.style.setProperty('padding-bottom','${bottom}px','important');})()",
      null,
    )
  }

  private class Client(val n: Int, val media: WebDriveMedia) : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
      if (WebDriveMedia.owns(request.url)) media.intercept(request) else null

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
      media.clear()
      (view as? PageView)?.forgetInput()
      event(n, JSONObject().put("e", "load").put("phase", "started").put("url", url ?: "about:blank"))
    }

    override fun onPageFinished(view: WebView, url: String?) {
      pages[n]?.let { if (it.insetTop > 0f || it.insetBottom > 0f) insets(it, it.insetTop, it.insetBottom) }
      event(n, JSONObject().put("e", "load").put("phase", "finished").put("url", url ?: "about:blank"))
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      media.clear()
      rendererGone(n, view, detail.didCrash())
      return true
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
      if (WebDriveMedia.owns(request.url)) return true
      if (!request.isForMainFrame || !request.hasGesture()) return false
      val url = request.url
      if (sameDocument(url, view.url)) return false
      open(url)
      return true
    }
  }

  /** Whether `url` only moves within the page showing (an in-page `#anchor`). */
  private fun sameDocument(url: Uri, current: String?): Boolean {
    if (current == null || url.fragment == null) return false
    return url.buildUpon().fragment(null).build().toString() == Uri.parse(current).buildUpon().fragment(null).build().toString()
  }

  private fun open(url: Uri) {
    val web = url.scheme == "http" || url.scheme == "https"
    App.command(JSONObject().put("cmd", "openURL").put("url", url.toString()).put("inApp", web))
  }

  private fun event(n: Int, v: JSONObject) {
    if (pages[n] == null) return
    Engine.nativeWebEvent(n, v.toString().toByteArray(Charsets.UTF_8))
  }

  private fun color(v: Any?): Int? {
    var s = v as? String ?: return null
    if (s.startsWith("#")) s = s.substring(1)
    val x = s.toLongOrNull(16) ?: return null
    return when (s.length) {
      6 -> (0xff000000 or x).toInt()
      8 -> (((x and 0xff) shl 24) or (x ushr 8)).toInt()
      else -> null
    }
  }
}
