import Foundation
import WebKit

/// The Drive pictures, sound and clips one page may show. The engine grants each as a token and
/// the signed link behind it (`webDriveMedia`); the page only ever learns
/// `stella-view-media://localhost/<token>`, which this answers by fetching the link itself,
/// ranges included, so a clip seeks. One per page: a token means nothing in another.
///
/// The page can show what it was granted and nothing more. Responses carry no CORS header, so
/// `fetch` and a canvas can't read them; only images, audio and video are served, under the
/// granted type with sniffing off, so none can run as a script or a style; and NativeWebViews
/// refuses to navigate any frame to one (an SVG opened as a document could run its scripts), with
/// a sandboxing CSP behind that. The signed link, its cookies and its errors never reach the page.
final class ViewMedia: NSObject, WKURLSchemeHandler, URLSessionDataDelegate {
  static let scheme = "stella-view-media"

  private struct Grant {
    let url: URL
    let mime: String
  }

  /// A load WebKit is waiting on. Leaves `loads` the moment it ends: WebKit raises if a task is
  /// answered after it was stopped or finished.
  private struct Load {
    let task: any WKURLSchemeTask
    let page: URL
    let mime: String
    let fetch: URLSessionDataTask
  }

  private var grants: [String: Grant] = [:]
  /// By the identifier of the session task fetching for it. Main thread only, as WebKit's calls are.
  private var loads: [Int: Load] = [:]
  private var session: URLSession?

  static func isMedia(_ url: URL?) -> Bool { url?.scheme?.lowercased() == scheme }

  /// Grants `token`, or takes back every grant when it is empty. Granting a token again gives it
  /// a fresh link.
  func grant(token: String, url: String, mime: String) {
    if token.isEmpty { return reset() }
    let type = mime.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    guard Self.matches(token, "[0-9a-f]{48}"), Self.matches(type, "(image|audio|video)/[a-z0-9.+-]+"),
          let link = URL(string: url), link.scheme?.lowercased() == "https", link.host != nil else {
      AppLog.shared.write("warn", "view media: refused a grant")
      return
    }
    grants[token] = Grant(url: link, mime: type)
  }

  /// Takes back every grant and ends what was loading.
  func reset() {
    grants.removeAll()
    let ended = loads.values
    loads.removeAll()
    for load in ended {
      load.fetch.cancel()
      load.task.didFailWithError(Self.failure)
    }
  }

  /// The page went: the session holds its delegate until it is invalidated.
  func close() {
    reset()
    session?.invalidateAndCancel()
    session = nil
  }

  /// Says nothing of the link: URLSession's own errors name it.
  private static var failure: NSError { NSError(domain: NSURLErrorDomain, code: NSURLErrorResourceUnavailable) }

  private static func matches(_ s: String, _ pattern: String) -> Bool {
    s.range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
  }

  private func fetcher() -> URLSession {
    if let session { return session }
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCredentialStorage = nil
    config.urlCache = nil
    let made = URLSession(configuration: config, delegate: self, delegateQueue: .main)
    session = made
    return made
  }

  func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
    let request = task.request
    guard let page = request.url, page.host == "localhost", page.query == nil, (request.httpMethod ?? "GET") == "GET",
          let grant = grants[String(page.path.dropFirst())] else {
      task.didFailWithError(Self.failure)
      return
    }
    var ask = URLRequest(url: grant.url)
    ask.httpShouldHandleCookies = false
    // As stored: a range and a length count the file's own bytes.
    ask.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    if let range = request.value(forHTTPHeaderField: "Range"), Self.matches(range, "bytes=([0-9]+-[0-9]*|-[0-9]+)") {
      ask.setValue(range, forHTTPHeaderField: "Range")
    }
    let fetch = fetcher().dataTask(with: ask)
    loads[fetch.taskIdentifier] = Load(task: task, page: page, mime: grant.mime, fetch: fetch)
    fetch.resume()
  }

  func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
    guard let (id, load) = loads.first(where: { $0.value.task === task }) else { return }
    loads[id] = nil
    load.fetch.cancel()
  }

  /// A signed link may send the fetch on, but never off https.
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(request.url?.scheme?.lowercased() == "https" ? request : nil)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let load = loads[dataTask.taskIdentifier] else { return completionHandler(.cancel) }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    // A page in place of the file (an error, a sign-in) isn't the file, whatever its status.
    let document = ["text/html", "application/xhtml+xml"].contains(response.mimeType?.lowercased() ?? "")
    // Only what a player needs: nothing else the storage said is the page's to see.
    var headers = [
      "Content-Type": load.mime,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
    ]
    for name in ["Content-Length", "Content-Range"] {
      if let value = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: name) { headers[name] = value }
    }
    guard status == 200 || status == 206, !document,
          let answer = HTTPURLResponse(url: load.page, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
      AppLog.shared.write("warn", "view media: the file answered \(status)\(document ? " with a page" : "")")
      end(dataTask, Self.failure)
      return completionHandler(.cancel)
    }
    load.task.didReceive(answer)
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    loads[dataTask.taskIdentifier]?.task.didReceive(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
    end(task, error == nil ? nil : Self.failure)
  }

  private func end(_ fetch: URLSessionTask, _ error: NSError?) {
    guard let load = loads.removeValue(forKey: fetch.taskIdentifier) else { return }
    if let error { load.task.didFailWithError(error) } else { load.task.didFinish() }
  }
}