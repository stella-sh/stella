import AVFoundation
import UIKit
import WebKit

/// Live voice's WebRTC peer: a hidden WKWebView running the voice page (TS
/// `ui/phone/voice/voice-page.ts`), whose RTCPeerConnection carries the microphone and Stella's
/// voice, and whose data channel carries the session's events. WebKit does the call-style audio
/// (echo cancellation, the loudspeaker route) as it does for any web call. TS drives it:
///
/// - `voice.open {html}`: loads the page (the microphone is asked for first, as for dictation)
///   and answers once it is ready.
/// - `voice.call {message}`: hands the page one JSON message (`offer`, `answer`, `send`, `mic`).
/// - `voice.close`: tears the page down and lets dictation's microphone warm up again.
///
/// What the page says comes back as `phone.voice` events. The page needs a secure origin for the
/// microphone, so it loads with an https base URL it never fetches from; TS does every request.
final class VoicePeer: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
  static let shared = VoicePeer()

  weak var container: UIView?
  private var view: WKWebView?
  var isOpen: Bool { view != nil }
  private var opening: [String: Any]?
  private var observers: [NSObjectProtocol] = []

  func handle(_ m: [String: Any]) -> Bool {
    switch m["cmd"] as? String {
    case "voice.open":
      open(m)
    case "voice.call":
      call(m)
    case "voice.close":
      close()
      PhoneRequests.reply(m, nil)
    default:
      return false
    }
    return true
  }

  private func open(_ m: [String: Any]) {
    guard let html = m["html"] as? String else { return PhoneRequests.fail(m, "The voice page is missing.") }
    close()
    let begin = {
      guard !Calls.shared.active else { return PhoneRequests.fail(m, "Call in progress", code: "busy") }
      // Dictation's prewarmed engine holds the session in its own mode: let it go while the call
      // owns the microphone.
      Mic.shared.holdForVoice(true)
      let config = WKWebViewConfiguration()
      config.allowsInlineMediaPlayback = true
      config.mediaTypesRequiringUserActionForPlayback = []
      config.websiteDataStore = .nonPersistent()
      config.userContentController.add(WeakHandler(self), name: "voice")
      #if STELLA_DEV
      // Dev launches can stand a recording in for the room (`STELLA_MIC_FILE`), as for dictation.
      if let path = ProcessInfo.processInfo.environment["STELLA_MIC_FILE"], let data = FileManager.default.contents(atPath: path) {
        let script = "window.__stellaMicFile = \"\(data.base64EncodedString())\";"
        config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
      }
      #endif
      // In the window (WebKit holds back capture and timers for a page that isn't), one point
      // big and under everything Rune draws.
      let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: config)
      view.isUserInteractionEnabled = false
      view.alpha = 0.01
      view.isOpaque = false
      view.uiDelegate = self
      view.navigationDelegate = self
      #if STELLA_DEV
      if #available(iOS 16.4, *) { view.isInspectable = true }
      #endif
      self.container?.insertSubview(view, at: 0)
      self.view = view
      self.opening = m
      UIApplication.shared.isIdleTimerDisabled = true
      self.observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { n in
        guard (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue else { return }
        PhoneRequests.event("voice", ["type": "interrupted"])
      })
      view.loadHTMLString(html, baseURL: URL(string: "https://voice.stella.invalid/"))
    }
    switch AVAudioApplication.shared.recordPermission {
    case .granted:
      begin()
    case .denied:
      PhoneRequests.fail(m, "Microphone access is needed for realtime voice.", code: "denied")
    default:
      AVAudioApplication.requestRecordPermission { granted in
        DispatchQueue.main.async {
          guard granted else { return PhoneRequests.fail(m, "Microphone access is needed for realtime voice.", code: "denied") }
          begin()
        }
      }
    }
  }

  private func call(_ m: [String: Any]) {
    guard let view, let message = m["message"] as? String else { return }
    // The message travels as a JSON string literal, so nothing in it is read as script.
    guard let literal = try? JSONSerialization.data(withJSONObject: [message]), let text = String(data: literal, encoding: .utf8) else { return }
    view.evaluateJavaScript("window.__voice && window.__voice.handle(\(text)[0])", completionHandler: nil)
  }

  private func close() {
    if let o = opening {
      PhoneRequests.fail(o, "The voice call ended.", code: "closed")
      opening = nil
    }
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers = []
    guard let view else { return }
    self.view = nil
    view.evaluateJavaScript("window.__voice && window.__voice.handle('{\"op\":\"close\"}')", completionHandler: nil)
    view.configuration.userContentController.removeScriptMessageHandler(forName: "voice")
    view.stopLoading()
    view.removeFromSuperview()
    UIApplication.shared.isIdleTimerDisabled = false
    // WebKit hands the session back as its capture ends; dictation warms up after that.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { Mic.shared.holdForVoice(false) }
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let text = message.body as? String,
          let data = text.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    if obj["type"] as? String == "ready", let o = opening {
      opening = nil
      PhoneRequests.reply(o, nil)
      return
    }
    PhoneRequests.event("voice", obj)
  }

  // The page's microphone is the app's: the person allowed it for Stella already.
  @available(iOS 15.0, *)
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(type == .microphone ? .grant : .deny)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    failOpen(error)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    failOpen(error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    PhoneRequests.event("voice", ["type": "error", "message": "The voice connection was interrupted."])
  }

  private func failOpen(_ error: Error) {
    guard let o = opening else { return }
    opening = nil
    PhoneRequests.fail(o, "The voice page couldn't load: \(error.localizedDescription)")
  }

  /// WKUserContentController holds its handlers strongly.
  private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
      target?.userContentController(c, didReceive: m)
    }
  }
}
