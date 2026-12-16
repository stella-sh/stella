import Foundation
import Network
import UIKit
import WebKit

/// The Drive pictures, sound and clips an HTML View may show. The engine grants a page each as a
/// token and the signed link behind it (`webDriveMedia`); the page only ever learns
/// `http://127.0.0.1:<port>/<token>`, which this answers by fetching the link itself, ranges
/// included, so a clip seeks.
///
/// A server on the phone's own loopback, not a `WKURLSchemeHandler`: WebKit taints a canvas or an
/// audio graph with what came from another origin, so a page can show it but not read it back,
/// except that it plays a custom scheme's video and sound as if they were the page's own (iOS
/// 26.2: `getImageData` and an `AnalyserNode` read them). Over http they are as protected as
/// pictures. Responses carry no CORS header, so `fetch` can't read them either.
///
/// The address alone opens nothing: the page knows it, and could hand it to `stella.fetch` or to
/// another app, which can reach the port. Each request must also carry its page's key, an HttpOnly
/// cookie in that page's own private data store (`admit`), which no script sees and nothing but that
/// page's web view sends. Tokens go when the page does or loads again. Only images, audio and video are served, under the granted
/// type with sniffing off, so none can run as a script or a style; and NativeWebViews refuses to
/// navigate any frame here (an SVG opened as a document could run its scripts), with a sandboxing
/// CSP behind that. The signed link, its cookies and its errors never reach the page.
final class ViewMedia: NSObject, URLSessionDataDelegate {
  static let shared = ViewMedia()

  private struct Grant {
    let page: UInt32
    let url: URL
    let mime: String
  }

  /// One request being answered, over its own connection.
  private final class Load {
    let connection: NWConnection
    var page: UInt32 = 0
    var mime = ""
    var asked = Data()
    var fetch: URLSessionDataTask?
    var answered = false
    /// Bytes handed to the connection the page hasn't taken yet; past `most`, the fetch waits.
    var pending = 0
    var held = false
    init(_ connection: NWConnection) { self.connection = connection }
  }

  private static let most = 4 << 20
  private static let least = 1 << 20

  /// Everything below is this queue's, the session's delegate calls and the connections' included.
  private let queue = DispatchQueue(label: "stella.view-media", qos: .userInitiated)
  private var grants: [String: Grant] = [:]
  /// Each page's key, as its web view sends it.
  private var keys: [UInt32: String] = [:]
  private var loads: [ObjectIdentifier: Load] = [:]
  private var fetches: [Int: Load] = [:]
  private var listener: NWListener?

  /// The port, read from any thread; 0 before the first start. Kept for the app's life: pages hold URLs to it.
  private let lock = NSLock()
  private var openPort: UInt16 = 0
  private var port: UInt16 {
    get { lock.withLock { openPort } }
    set { lock.withLock { openPort = newValue } }
  }

  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCredentialStorage = nil
    config.urlCache = nil
    let calls = OperationQueue()
    calls.maxConcurrentOperationCount = 1
    calls.underlyingQueue = queue
    return URLSession(configuration: config, delegate: self, delegateQueue: calls)
  }()

  // MARK: What the engine and the pages' host ask

  /// Where pages load from (`http://127.0.0.1:<port>`), starting the server the first time; nil if
  /// it couldn't start. Called on the JS thread, which waits for the port (a few milliseconds, once).
  func origin() -> String? {
    if port == 0 {
      let ready = DispatchSemaphore(value: 0)
      queue.async { self.listen { ready.signal() } }
      _ = ready.wait(timeout: .now() + 2)
    }
    let port = port
    return port == 0 ? nil : "http://127.0.0.1:\(port)"
  }

  /// Whether a page asks to open this server's address.
  func serves(_ url: URL?) -> Bool {
    let port = port
    return port != 0 && url?.port == Int(port) && ["127.0.0.1", "localhost"].contains(url?.host?.lowercased() ?? "")
  }

  /// Gives page `page` its key, in the cookies of its own (never a shared or lasting) data store,
  /// then calls `done`: the page loads after that. Cookies don't know ports, so the page is first
  /// kept from every other port of this phone, where another app could be waiting for the key; a
  /// page that can't be gets no key, so no Drive media. Main thread.
  func admit(page: UInt32, _ config: WKWebViewConfiguration, _ done: @escaping () -> Void) {
    let store = config.websiteDataStore
    let pages = config.userContentController
    fence { [weak self] rules in
      var raw = [UInt8](repeating: 0, count: 32)
      guard let self, let rules, !store.isPersistent, SecRandomCopyBytes(kSecRandomDefault, raw.count, &raw) == errSecSuccess else { return done() }
      let key = raw.map { String(format: "%02x", $0) }.joined()
      guard let cookie = HTTPCookie(properties: [
        .domain: "127.0.0.1", .path: "/", .name: "stella-view-media", .value: key,
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
      ]) else { return done() }
      pages.add(rules)
      self.queue.async { self.keys[page] = key }
      store.httpCookieStore.setCookie(cookie) { done() }
    }
  }

  /// The rules that keep a page to this server's port among the phone's own; made once for the port.
  private var rules: WKContentRuleList?
  private func fence(_ done: @escaping (WKContentRuleList?) -> Void) {
    if let rules { return done(rules) }
    DispatchQueue.global(qos: .userInitiated).async {
      guard let origin = self.origin() else { return DispatchQueue.main.async { done(nil) } }
      let only = origin.replacingOccurrences(of: ".", with: "\\\\.")
      let list = """
        [{"trigger":{"url-filter":"^[a-z]+://127\\\\.0\\\\.0\\\\.1[:/]"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^\(only)/"},"action":{"type":"ignore-previous-rules"}}]
        """
      DispatchQueue.main.async {
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "stella-view-media", encodedContentRuleList: list) { made, error in
          if let error { AppLog.shared.write("warn", "view media: no page rules (\(error.localizedDescription))") }
          self.rules = made
          done(made)
        }
      }
    }
  }

  /// The page went.
  func gone(page: UInt32) {
    reset(page: page)
    queue.async { self.keys[page] = nil }
  }

  /// Grants page `page` a token, or takes back all of its grants when the token is empty. Granting
  /// a token again gives it a fresh link.
  func grant(page: UInt32, token: String, url: String, mime: String) {
    if token.isEmpty { return reset(page: page) }
    let type = mime.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    guard Self.matches(token, "[0-9a-f]{48}"), Self.matches(type, "(image|audio|video)/[a-z0-9.+-]+"),
          let link = URL(string: url), link.scheme?.lowercased() == "https", link.host != nil else {
      AppLog.shared.write("warn", "view media: refused a grant")
      return
    }
    queue.async { self.grants[token] = Grant(page: page, url: link, mime: type) }
  }

  /// Takes back every grant of a page and ends what was loading for it.
  func reset(page: UInt32) {
    queue.async {
      self.grants = self.grants.filter { $0.value.page != page }
      for load in Array(self.loads.values) where load.page == page { self.drop(load) }
    }
  }

  private static func matches(_ s: String, _ pattern: String) -> Bool {
    s.range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
  }

  // MARK: The server

  private func listen(tries: Int = 10, _ done: (() -> Void)? = nil) {
    if let listener, case .ready = listener.state { done?(); return }
    listener?.stateUpdateHandler = nil
    listener?.cancel()
    let at = NWEndpoint.Port(rawValue: port) ?? .any
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: at)
    guard let made = try? NWListener(using: parameters) else {
      AppLog.shared.write("warn", "view media: no listener")
      done?()
      return
    }
    listener = made
    made.newConnectionHandler = { [weak self] in self?.accept($0) }
    made.stateUpdateHandler = { [weak self, weak made] state in
      guard let self, let made, self.listener === made else { return }
      switch state {
      case .ready:
        if self.port == 0 { self.follow() }
        self.port = made.port?.rawValue ?? 0
        done?()
      case .failed(let error):
        AppLog.shared.write("warn", "view media: the server stopped (\(error))")
        made.cancel()
        self.listener = nil
        done?()
        // iOS takes a suspended app's sockets; pages still hold URLs to this port.
        if tries > 0 { self.queue.asyncAfter(deadline: .now() + 0.3) { if self.listener == nil { self.listen(tries: tries - 1) } } }
      default:
        break
      }
    }
    made.start(queue: queue)
  }

  /// Back in front, the server is there again if iOS took its socket while the app was suspended.
  private func follow() {
    NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [weak self] _ in
      self?.queue.async { self?.listen() }
    }
  }

  private func accept(_ connection: NWConnection) {
    let load = Load(connection)
    loads[ObjectIdentifier(load)] = load
    connection.stateUpdateHandler = { [weak self, weak load] state in
      guard let self, let load else { return }
      switch state {
      case .failed, .cancelled: self.drop(load)
      default: break
      }
    }
    connection.start(queue: queue)
    read(load)
    // A connection that never asks for anything doesn't stay.
    queue.asyncAfter(deadline: .now() + 10) { [weak self, weak load] in
      if let self, let load, load.fetch == nil, !load.answered { self.drop(load) }
    }
  }

  /// The request, then (with nothing more to come) whether the page let go of it.
  private func read(_ load: Load) {
    load.connection.receive(minimumIncompleteLength: 1, maximumLength: 16 << 10) { [weak self, weak load] data, _, complete, error in
      guard let self, let load, self.loads[ObjectIdentifier(load)] != nil else { return }
      if complete || error != nil { return self.drop(load) }
      if load.fetch == nil, !load.answered, let data {
        load.asked.append(data)
        if let end = load.asked.range(of: Data("\r\n\r\n".utf8)) {
          self.answer(load, String(decoding: load.asked[..<end.lowerBound], as: UTF8.self))
        } else if load.asked.count > 32 << 10 {
          return self.drop(load)
        }
      }
      self.read(load)
    }
  }

  private func answer(_ load: Load, _ request: String) {
    var lines = request.components(separatedBy: "\r\n")
    let line = lines.removeFirst().split(separator: " ")
    var headers: [String: String] = [:]
    for l in lines {
      guard let colon = l.firstIndex(of: ":") else { continue }
      headers[l[..<colon].lowercased()] = l[l.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }
    guard line.count == 3, line[0] == "GET", headers["host"] == "127.0.0.1:\(port)", let grant = grants[String(line[1].dropFirst())],
          let key = keys[grant.page], Self.cookies(headers["cookie"]).contains("stella-view-media=\(key)"), headers["origin"] == nil else {
      return refuse(load, "404 Not Found")
    }
    load.page = grant.page
    load.mime = grant.mime
    var ask = URLRequest(url: grant.url)
    ask.httpShouldHandleCookies = false
    // As stored: a range and a length count the file's own bytes.
    ask.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    if let range = headers["range"], Self.matches(range, "bytes=([0-9]+-[0-9]*|-[0-9]+)") {
      ask.setValue(range, forHTTPHeaderField: "Range")
    }
    let fetch = session.dataTask(with: ask)
    load.fetch = fetch
    fetches[fetch.taskIdentifier] = load
    fetch.resume()
  }

  private static func cookies(_ header: String?) -> [String] {
    (header ?? "").split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
  }

  private func refuse(_ load: Load, _ status: String) {
    load.answered = true
    let head = "HTTP/1.1 \(status)\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    load.connection.send(content: Data(head.utf8), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self, weak load] _ in
      if let self, let load { self.drop(load) }
    })
  }

  private func drop(_ load: Load) {
    guard loads.removeValue(forKey: ObjectIdentifier(load)) != nil else { return }
    if let fetch = load.fetch {
      fetches[fetch.taskIdentifier] = nil
      fetch.cancel()
    }
    load.connection.stateUpdateHandler = nil
    load.connection.cancel()
  }

  // MARK: The file behind a token

  /// A signed link may send the fetch on, but never off https.
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(request.url?.scheme?.lowercased() == "https" ? request : nil)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let load = fetches[dataTask.taskIdentifier] else { return completionHandler(.cancel) }
    let from = response as? HTTPURLResponse
    let status = from?.statusCode ?? 0
    // A page in place of the file (an error, a sign-in) isn't the file, whatever its status.
    let document = ["text/html", "application/xhtml+xml"].contains(response.mimeType?.lowercased() ?? "")
    guard status == 200 || status == 206, !document else {
      AppLog.shared.write("warn", "view media: the file answered \(status)\(document ? " with a page" : "")")
      fetches[dataTask.taskIdentifier] = nil
      refuse(load, status == 416 ? "416 Range Not Satisfiable" : "502 Bad Gateway")
      return completionHandler(.cancel)
    }
    // Only what a player needs: nothing else the storage said is the page's to see.
    var head = "HTTP/1.1 \(status == 206 ? "206 Partial Content" : "200 OK")\r\n"
    head += "Content-Type: \(load.mime)\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; sandbox\r\n"
    head += "Cache-Control: no-store\r\nAccept-Ranges: bytes\r\nConnection: close\r\n"
    for name in ["Content-Length", "Content-Range"] {
      if let value = from?.value(forHTTPHeaderField: name) { head += "\(name): \(value)\r\n" }
    }
    load.answered = true
    load.connection.send(content: Data((head + "\r\n").utf8), completion: .contentProcessed { _ in })
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let load = fetches[dataTask.taskIdentifier] else { return }
    load.pending += data.count
    if load.pending > Self.most, !load.held {
      load.held = true
      dataTask.suspend()
    }
    load.connection.send(content: data, completion: .contentProcessed { [weak self, weak load] error in
      guard let self, let load, self.loads[ObjectIdentifier(load)] != nil else { return }
      if error != nil { return self.drop(load) }
      load.pending -= data.count
      if load.held, load.pending < Self.least {
        load.held = false
        load.fetch?.resume()
      }
    })
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
    guard let load = fetches.removeValue(forKey: task.taskIdentifier) else { return }
    if error == nil {
      // Closed once the page has what was sent.
      load.connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self, weak load] _ in
        if let self, let load { self.drop(load) }
      })
    } else if load.answered {
      drop(load)
    } else {
      refuse(load, "502 Bad Gateway")
    }
  }
}