import SafariServices
import UIKit
import WebKit

/// `<webview>` on iOS: a `WKWebView` placed over the box Rune lays out for it, as text fields are
/// (NativeFields). Rune keeps the box in layout and paints its fill; the page scrolls, zooms and
/// follows the window's light or dark scheme (`prefers-color-scheme`) on its own. A link to
/// another page opens in Safari's in-app view (or with the system, for `mailto:` and the like)
/// rather than replacing the page. The page talks to its element as on the desktop: what it posts
/// through `window.__stellaBridge` (and its `preload` script, run before its own) arrives as the
/// element's `message`, and `webview.post` reaches it as a `message` event.
///
/// What Rune paints over the page (a button laid on it, a popover opened from one) is cut out of
/// the view (`webCuts`), so it shows and takes its touches there. Engine messages: web /
/// webPlace / webHide / webCuts / webGone (engine/src/mobile/native.rs, webview.rs), webLoad / webEval / webDriveMedia (engine/src/mobile/commands.rs).
///
/// The app's JS has no `navigator.userActivation` for a page, so each message carries `activated`:
/// whether the user's own tap or typing in this page made it, as a browser's transient activation
/// (`PageView.activated`). Only the page's main frame is heard: an iframe it embeds is not the page.
final class NativeWebViews: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  static let shared = NativeWebViews()

  weak var container: UIView?

  /// Lets the page's tap watch recognize beside WebKit's recognizers (its own object, so no
  /// delegate method lands on the WKWebView subclass, which WebKit may answer itself).
  private final class Beside: NSObject, UIGestureRecognizerDelegate {
    static let shared = Beside()
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
  }

  /// Takes only the touches that land on the page itself: where Rune draws over it (a button
  /// laid on the page shows through its transparent background), the touch is Rune's.
  private final class PageView: WKWebView {
    var n: UInt32 = 0
    /// When the user last tapped the page (`CACurrentMediaTime`), 0 for never.
    private var lastTap: CFTimeInterval = 0
    /// How long a tap keeps the page activated, as WebKit's transient activation.
    private static let activation: CFTimeInterval = 5

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
      super.init(frame: frame, configuration: configuration)
      // Sees every tap that ends on the page without taking it from WebKit: it neither cancels
      // nor delays the page's touches, and recognizes beside WebKit's own recognizers. A scroll,
      // a pinch or a long hold fails it, as they give a page no activation in a browser.
      let tap = UITapGestureRecognizer(target: self, action: #selector(stellaTapped(_:)))
      tap.cancelsTouchesInView = false
      tap.delaysTouchesBegan = false
      tap.delaysTouchesEnded = false
      tap.delegate = Beside.shared
      addGestureRecognizer(tap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    @objc private func stellaTapped(_ g: UITapGestureRecognizer) {
      if g.state == .ended { lastTap = CACurrentMediaTime() }
    }

    /// How long after the user's last tap a keyboard up for a field in the page still counts: the
    /// keyboard types into WebKit's own text view, which this view can't watch, so the page's
    /// Enter-to-submit is taken as the user's for a while after they tapped into the field, but a
    /// field the page keeps focused doesn't grant it forever.
    private static let typing: CFTimeInterval = 60

    /// A new page starts with no tap of the user's behind it.
    func forgetInput() { lastTap = 0 }

    /// Whether what the page posts now comes from the user: a tap on it in the last few seconds,
    /// or the keyboard is up for a field in it that the user tapped into within [typing].
    var activated: Bool {
      guard lastTap > 0 else { return false }
      let since = CACurrentMediaTime() - lastTap
      if since <= Self.activation { return true }
      return since <= Self.typing && KeyboardWatch.shared.liveValue > 0 && Self.holdsFirstResponder(self)
    }

    private static func holdsFirstResponder(_ v: UIView) -> Bool {
      v.isFirstResponder || v.subviews.contains(where: holdsFirstResponder)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
      guard let hit = super.hitTest(point, with: event) else { return nil }
      guard let rune = superview as? RuneView, let host = rune.host else { return hit }
      let p = convert(point, to: rune)
      return sme_web_hit(host, n, Float(p.x), Float(p.y)) ? hit : nil
    }
  }

  /// The desktop's PARENT_SHIM (desktop-rune/engine/src/webview.rs) over WebKit's message handler.
  private static let bridge = WKUserScript(source: """
    (() => {
      if (window.__stellaBridge) return;
      const post = (data, targetOrigin) => window.webkit.messageHandlers.stella.postMessage(JSON.stringify({ data, targetOrigin: targetOrigin ?? "*" }));
      const host = { postMessage: post };
      window.__stellaBridge = { post, receive(data, origin) { window.dispatchEvent(new MessageEvent("message", { data, origin: origin ?? "stella://host" })); } };
      if (window.parent === window) {
        try { Object.defineProperty(window, "parent", { get: () => host, configurable: true }); } catch {}
        try { Object.defineProperty(window, "top", { get: () => host, configurable: true }); } catch {}
      }
    })();
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

  private final class Page {
    let view: PageView
    var url: String?
    var html: String?
    /// Its key to its Drive media is on the way: what it was last given to show loads after it.
    var admitting = false
    var waiting: [String: Any]?
    var preload: String?
    var scrollInsetTop: CGFloat = 0
    var scrollInsetBottom: CGFloat = 0
    var safeTop: CGFloat = 0
    var featherBg: UIColor?
    var feather: CAGradientLayer?
    var appliedInitialOffset = false
    /// When iOS ended this page's process lately: a page that keeps dying isn't reloaded forever.
    var ended: [Date] = []
    /// Rects Rune paints over the page, in the view's points, with their corner radii
    /// (top-left, top-right, bottom-right, bottom-left).
    var cuts: [(CGRect, [CGFloat])] = []
    init(view: PageView) { self.view = view }
  }

  private var pages: [UInt32: Page] = [:]

  /// Every page goes: the JS that opened them is being started again.
  func removeAll() {
    for n in Array(pages.keys) { handle(["t": "webGone", "n": NSNumber(value: n)]) }
  }

  /// The view showing page `n`, if any.
  func view(_ n: UInt32) -> UIView? { pages[n]?.view }

  func handle(_ m: [String: Any]) {
    guard let t = m["t"] as? String else { return }
    let n = (m["n"] as? NSNumber)?.uint32Value ?? 0
    switch t {
    case "web":
      configure(n, m)
    case "webPlace":
      guard let page = pages[n], let r = m["rect"] as? [NSNumber], r.count == 4 else { return }
      let frame = CGRect(x: CGFloat(r[0].doubleValue), y: CGFloat(r[1].doubleValue), width: CGFloat(r[2].doubleValue), height: CGFloat(r[3].doubleValue))
      if page.view.frame != frame {
        // Exactly where this frame drew the box, so the page rides the sheet's spring with it.
        let resized = page.view.frame.size != frame.size
        UIView.performWithoutAnimation { page.view.frame = frame }
        if resized {
          mask(page)
          updateFeather(page)
        }
      }
      page.view.isHidden = false
    case "webCuts":
      guard let page = pages[n], let cuts = m["cuts"] as? [[NSNumber]] else { return }
      page.cuts = cuts.filter { $0.count == 8 }.map { c in
        let v = c.map { CGFloat($0.doubleValue) }
        return (CGRect(x: v[0], y: v[1], width: v[2], height: v[3]), Array(v[4...7]))
      }
      mask(page)
    case "webEval":
      pages[n]?.view.evaluateJavaScript(m["js"] as? String ?? "")
    case "webLoad":
      guard let page = pages[n] else { return }
      page.html = nil
      page.url = nil
      load(page, m)
    case "webDriveMedia":
      guard pages[n] != nil else { return }
      ViewMedia.shared.grant(page: n, token: m["token"] as? String ?? "", url: m["url"] as? String ?? "", mime: m["mime"] as? String ?? "")
    case "webHide":
      pages[n]?.view.isHidden = true
    case "webGone":
      guard let page = pages.removeValue(forKey: n) else { return }
      ViewMedia.shared.gone(page: n)
      page.view.stopLoading()
      page.view.navigationDelegate = nil
      page.view.uiDelegate = nil
      page.view.configuration.userContentController.removeScriptMessageHandler(forName: "stella")
      page.view.configuration.userContentController.removeAllUserScripts()
      page.feather?.removeFromSuperlayer()
      page.feather = nil
      page.view.layer.mask = nil
      page.view.loadHTMLString("", baseURL: nil)
      page.view.removeFromSuperview()
    default:
      break
    }
  }

  /// Leaves the cuts to Rune: the page shows everywhere else.
  private func mask(_ page: Page) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    guard !page.cuts.isEmpty else {
      page.view.layer.mask = nil
      return
    }
    let shape = (page.view.layer.mask as? CAShapeLayer) ?? CAShapeLayer()
    // The cuts as one shape first: a button over a glass bar (the Inbox circle beside the
    // composer, an icon on its glass) overlaps the bar's cut, and under even-odd a spot covered
    // twice would show the page again.
    var holes: CGPath?
    for (r, k) in page.cuts {
      let cut = CGMutablePath()
      addRoundedRect(cut, r, k)
      holes = holes.map { $0.union(cut) } ?? cut
    }
    let path = CGMutablePath()
    path.addRect(page.view.bounds)
    if let holes { path.addPath(holes) }
    shape.frame = page.view.bounds
    shape.fillRule = .evenOdd
    shape.path = path
    page.view.layer.mask = shape
  }

  private func addRoundedRect(_ path: CGMutablePath, _ r: CGRect, _ k: [CGFloat]) {
    let limit = min(r.width, r.height) / 2
    let (tl, tr, br, bl) = (min(k[0], limit), min(k[1], limit), min(k[2], limit), min(k[3], limit))
    path.move(to: CGPoint(x: r.minX + tl, y: r.minY))
    path.addArc(tangent1End: CGPoint(x: r.maxX, y: r.minY), tangent2End: CGPoint(x: r.maxX, y: r.maxY), radius: tr)
    path.addArc(tangent1End: CGPoint(x: r.maxX, y: r.maxY), tangent2End: CGPoint(x: r.minX, y: r.maxY), radius: br)
    path.addArc(tangent1End: CGPoint(x: r.minX, y: r.maxY), tangent2End: CGPoint(x: r.minX, y: r.minY), radius: bl)
    path.addArc(tangent1End: CGPoint(x: r.minX, y: r.minY), tangent2End: CGPoint(x: r.maxX, y: r.minY), radius: tl)
    path.closeSubpath()
  }

  private func configure(_ n: UInt32, _ m: [String: Any]) {
    let page = pages[n] ?? make(n, document: m["html"] is String)
    let view = page.view
    let transparent = m["transparent"] as? Bool ?? false
    // Before its first paint (and past its edges) a page shows these, never WebKit's white: clear
    // over Rune's own box, or the box's fill, or the app's theme (the window carries it).
    view.backgroundColor = transparent ? .clear : (color(m["fill"]) ?? .systemBackground)
    view.scrollView.backgroundColor = view.backgroundColor
    view.underPageBackgroundColor = view.backgroundColor
    let radius = CGFloat((m["radius"] as? NSNumber)?.doubleValue ?? 0)
    view.layer.cornerRadius = radius
    view.layer.masksToBounds = radius > 0
    view.accessibilityLabel = m["label"] as? String
    let preload = m["preload"] as? String
    if preload != page.preload {
      page.preload = preload
      let scripts = view.configuration.userContentController
      scripts.removeAllUserScripts()
      scripts.addUserScript(Self.bridge)
      if let preload {
        scripts.addUserScript(WKUserScript(source: preload, injectionTime: .atDocumentStart, forMainFrameOnly: true))
      }
      // Scripts apply from the next load on.
      page.html = nil
      page.url = nil
    }
    load(page, m)
  }

  private func load(_ page: Page, _ m: [String: Any]) {
    if page.admitting {
      page.waiting = m
      return
    }
    let view = page.view
    if let html = m["html"] as? String {
      if html != page.html {
        page.html = html
        page.url = nil
        ViewMedia.shared.reset(page: view.n)
        view.loadHTMLString(html, baseURL: nil)
      }
    } else if let s = m["url"] as? String, s != page.url, let url = URL(string: s) {
      page.url = s
      page.html = nil
      ViewMedia.shared.reset(page: view.n)
      if url.isFileURL {
        view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
      } else {
        view.load(URLRequest(url: url))
      }
    }
  }

  /// `document`: the page is given as HTML, not a site whose sign-in should last. It has a data
  /// store of its own, which holds its key to its Drive media (ViewMedia.swift).
  private func make(_ n: UInt32, document: Bool) -> Page {
    let config = WKWebViewConfiguration()
    if document {
      config.websiteDataStore = .nonPersistent()
    }
    config.userContentController.add(self, name: "stella")
    config.userContentController.addUserScript(Self.bridge)
    config.allowsInlineMediaPlayback = true
    config.dataDetectorTypes = [.link, .phoneNumber]
    let view = PageView(frame: .zero, configuration: config)
    view.n = n
    view.isOpaque = false
    view.isHidden = true
    view.navigationDelegate = self
    view.uiDelegate = self
    view.scrollView.showsVerticalScrollIndicator = false
    view.scrollView.showsHorizontalScrollIndicator = false
    view.scrollView.contentInsetAdjustmentBehavior = .never
    let page = Page(view: view)
    if document {
      page.admitting = true
      ViewMedia.shared.admit(page: n, config) { [weak self, weak page] in
        guard let self, let page, self.pages[n] === page else { return }
        page.admitting = false
        if let m = page.waiting {
          page.waiting = nil
          self.load(page, m)
        }
      }
    }
    pages[n] = page
    // Place web views behind native text fields so a floating composer over the page keeps its
    // caret, text and touches on top.
    container?.insertSubview(view, at: 0)
    return page
  }

  private func updateFeather(_ page: Page) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    guard page.safeTop > 0 else {
      page.feather?.removeFromSuperlayer()
      page.feather = nil
      return
    }
    let layer = page.feather ?? {
      let g = CAGradientLayer()
      g.locations = [0, 0.55, 1]
      g.startPoint = CGPoint(x: 0.5, y: 0)
      g.endPoint = CGPoint(x: 0.5, y: 1)
      g.zPosition = 999
      page.view.layer.addSublayer(g)
      page.feather = g
      return g
    }()
    let dark = page.view.traitCollection.userInterfaceStyle == .dark
    let base = page.featherBg ?? (dark ? UIColor(red: 0.06, green: 0.063, blue: 0.075, alpha: 1) : UIColor.white)
    layer.frame = CGRect(x: 0, y: 0, width: page.view.bounds.width, height: page.safeTop + 12)
    layer.colors = [base.cgColor, base.withAlphaComponent(0.75).cgColor, base.withAlphaComponent(0).cgColor]
  }

  private func applyInsets(_ page: Page, top: CGFloat, bottom: CGFloat, safeTop: CGFloat, bg: UIColor?) {
    let changed = abs(page.scrollInsetTop - top) > 0.5 || abs(page.scrollInsetBottom - bottom) > 0.5
    page.scrollInsetTop = top
    page.scrollInsetBottom = bottom
    if safeTop > 0 { page.safeTop = safeTop }
    if let bg { page.featherBg = bg }
    let sv = page.view.scrollView
    let atTop = !page.appliedInitialOffset || sv.contentOffset.y <= -sv.contentInset.top + 2
    sv.contentInset = UIEdgeInsets(top: top, left: 0, bottom: bottom, right: 0)
    sv.verticalScrollIndicatorInsets = sv.contentInset
    if (changed || !page.appliedInitialOffset) && atTop && top > 0 {
      sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: -top), animated: false)
      page.appliedInitialOffset = true
    }
    updateFeather(page)
  }

  /// What the page posted through `window.__stellaBridge`. WebKit gives the handler to every
  /// frame; only the page's own (main) frame is heard.
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let view = message.webView as? PageView, let body = message.body as? String,
          let data = body.data(using: .utf8),
          let v = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
    if let payload = v["data"] as? [String: Any], let kind = payload["type"] as? String, let page = pages[view.n] {
      if kind == "stella:web-insets" {
        let top = CGFloat((payload["top"] as? NSNumber)?.doubleValue ?? 0)
        let bottom = CGFloat((payload["bottom"] as? NSNumber)?.doubleValue ?? 0)
        let safeTop = CGFloat((payload["safeTop"] as? NSNumber)?.doubleValue ?? 0)
        applyInsets(page, top: top, bottom: bottom, safeTop: safeTop, bg: color(payload["bg"]))
        return
      }
      if kind == "stella:web-insets-bg" {
        page.featherBg = color(payload["bg"])
        updateFeather(page)
        return
      }
    }
    // Only what the page may say: its fields can't stand for the event's own (its node, its kind).
    event(view.n, ["e": "message", "data": v["data"] ?? NSNull(), "targetOrigin": v["targetOrigin"] as? String ?? "*", "activated": view.activated])
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    guard let view = webView as? PageView else { return }
    view.forgetInput()
    event(view.n, ["e": "load", "phase": "started", "url": webView.url?.absoluteString ?? "about:blank"])
  }

  /// Another document took the page's place (it reloaded itself, say): what the last one was
  /// granted isn't the new one's. It asks again.
  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    guard let view = webView as? PageView else { return }
    ViewMedia.shared.reset(page: view.n)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard let view = webView as? PageView else { return }
    ViewMedia.shared.reset(page: view.n)
    // WebKit leaves the view blank for good once its process is gone (memory, a WebKit crash): show the page again.
    guard let page = pages[view.n] else { return }
    page.ended = page.ended.filter { $0.timeIntervalSinceNow > -60 } + [Date()]
    guard page.ended.count <= 3 else { return }
    if let html = page.html {
      view.loadHTMLString(html, baseURL: nil)
    } else if let s = page.url, let url = view.url ?? URL(string: s) {
      if url.isFileURL {
        view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
      } else {
        view.load(URLRequest(url: url))
      }
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard let view = webView as? PageView else { return }
    if let page = pages[view.n], page.scrollInsetTop > 0 || page.scrollInsetBottom > 0 {
      applyInsets(page, top: page.scrollInsetTop, bottom: page.scrollInsetBottom, safeTop: page.safeTop, bg: page.featherBg)
    }
    if let title = webView.title, !title.isEmpty { event(view.n, ["e": "title", "title": title]) }
    event(view.n, ["e": "load", "phase": "finished", "url": webView.url?.absoluteString ?? "about:blank"])
  }

  private func event(_ n: UInt32, _ v: [String: Any]) {
    guard pages[n] != nil, let data = try? JSONSerialization.data(withJSONObject: v) else { return }
    data.withUnsafeBytes { raw in
      sme_web_event(n, raw.bindMemory(to: UInt8.self).baseAddress, raw.count)
    }
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    // Media is shown, never opened: as a document, in any frame, an SVG could run its scripts.
    if ViewMedia.shared.serves(action.request.url) {
      decisionHandler(.cancel)
      return
    }
    guard action.navigationType == .linkActivated, let url = action.request.url, !sameDocument(url, webView.url) else {
      decisionHandler(.allow)
      return
    }
    decisionHandler(.cancel)
    open(url)
  }

  /// `target="_blank"` links and `window.open`.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, !ViewMedia.shared.serves(url) { open(url) }
    return nil
  }

  /// Whether `url` only moves within the page showing (an in-page `#anchor`).
  private func sameDocument(_ url: URL, _ current: URL?) -> Bool {
    guard let current, url.fragment != nil else { return false }
    var a = URLComponents(url: url, resolvingAgainstBaseURL: false)
    var b = URLComponents(url: current, resolvingAgainstBaseURL: false)
    a?.fragment = nil
    b?.fragment = nil
    return a?.string == b?.string
  }

  private func open(_ url: URL) {
    if url.scheme == "http" || url.scheme == "https" {
      var top = container?.window?.rootViewController
      while let presented = top?.presentedViewController { top = presented }
      top?.present(SFSafariViewController(url: url), animated: true)
    } else {
      UIApplication.shared.open(url)
    }
  }

  #if STELLA_DEV
  private var shown: WKWebView? { pages.values.map(\.view).first { !$0.isHidden && $0.window != nil } }

  func debugScroll(to y: CGFloat) {
    guard let sv = shown?.scrollView else { return }
    sv.setContentOffset(CGPoint(x: 0, y: y - sv.contentInset.top), animated: true)
  }

  func debugEval(_ js: String) {
    shown?.evaluateJavaScript(js) { result, error in
      AppLog.shared.write("info", "driver: webjs → \(error.map { "\($0)" } ?? result.map { "\($0)" } ?? "nil")")
    }
  }
  #endif

  private func color(_ v: Any?) -> UIColor? {
    guard var s = v as? String else { return nil }
    if s.hasPrefix("#") { s.removeFirst() }
    var n: UInt64 = 0
    guard Scanner(string: s).scanHexInt64(&n) else { return nil }
    switch s.count {
    case 6: return UIColor(red: CGFloat((n >> 16) & 0xff) / 255, green: CGFloat((n >> 8) & 0xff) / 255, blue: CGFloat(n & 0xff) / 255, alpha: 1)
    case 8: return UIColor(red: CGFloat((n >> 24) & 0xff) / 255, green: CGFloat((n >> 16) & 0xff) / 255, blue: CGFloat((n >> 8) & 0xff) / 255, alpha: CGFloat(n & 0xff) / 255)
    default: return nil
    }
  }
}
