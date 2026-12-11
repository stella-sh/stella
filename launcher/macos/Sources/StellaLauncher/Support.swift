import CryptoKit
import Foundation

struct LauncherError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

struct LauncherPaths {
    let root: URL
    let isolated: Bool
    var server: ServerConfig? = nil

    static func resolve() -> LauncherPaths {
        let raw = ProcessInfo.processInfo.environment["STELLA_LAUNCHER_ROOT"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !raw.isEmpty {
            let expanded = (raw as NSString).expandingTildeInPath
            return LauncherPaths(root: URL(fileURLWithPath: expanded).standardizedFileURL, isolated: true)
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return LauncherPaths(root: support.appendingPathComponent("Stella"), isolated: false)
    }

    var serverFile: URL { root.appendingPathComponent("server.json") }
    private var installRoot: URL {
        guard let server else { return root }
        return root.appendingPathComponent("servers").appendingPathComponent(server.serverId)
    }
    var app: URL { installRoot.appendingPathComponent("app") }
    var appStaging: URL { installRoot.appendingPathComponent("app.partial") }
    var runtimes: URL { root.appendingPathComponent("runtimes") }
    var bundles: URL { root.appendingPathComponent("bundles") }
    var logs: URL { root.appendingPathComponent("logs") }
    var launcherLog: URL { logs.appendingPathComponent("launcher.log") }
    var electronLog: URL { logs.appendingPathComponent("electron.log") }
    var installLog: URL { logs.appendingPathComponent("install.log") }
    var signingPub: URL { root.appendingPathComponent("signing.pub") }
    var stateFile: URL { installRoot.appendingPathComponent("launcher-state.json") }
    var startReadyFile: URL { installRoot.appendingPathComponent("start-ready") }
    var lockFile: URL { root.appendingPathComponent("launcher.lock") }
    var isolatedUserData: URL { root.appendingPathComponent("user-data") }
    var isolatedHome: URL { root.appendingPathComponent("stella-home") }
    var hydrationFile: URL { root.appendingPathComponent("hydration.json") }
}

struct ServerConfig: Equatable {
    let origin: String
    let serverId: String
    let name: String

    static func normalizeOrigin(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil
        else { return nil }
        let local = host == "localhost" || host == "127.0.0.1"
        guard scheme == "https" || (scheme == "http" && local) else { return nil }
        guard url.path.isEmpty || url.path == "/", url.query == nil, url.fragment == nil else { return nil }
        return url.port.map { "\(scheme)://\(host):\($0)" } ?? "\(scheme)://\(host)"
    }

    static func load(_ file: URL) -> ServerConfig? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let origin = (json["origin"] as? String).flatMap(normalizeOrigin),
              let serverId = json["serverId"] as? String,
              serverId.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil
        else {
            log("server: ignoring \(file.path): not a valid server file")
            return nil
        }
        if origin == normalizeOrigin(Pins.defaultBackendURL) { return nil }
        let name = (json["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return ServerConfig(origin: origin, serverId: serverId, name: name.isEmpty ? "Stella" : String(name.prefix(80)))
    }
}

enum Deployment {
    private static func value(_ key: String, _ fallback: String) -> String {
        let configured = (Bundle.main.object(forInfoDictionaryKey: key) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return configured.isEmpty ? fallback : configured
    }

    static let backendURL = value("StellaBackendURL", "https://stella-v2-cloud-builder-prod.fromyou.workers.dev")
    static let releasesURL = value("StellaReleasesURL", "https://dl.stella.sh")
    static let appleTeamID = value("StellaAppleTeamID", "7UVYHQ763X")
    static let published = value("StellaLauncherPublished", "0") == "1"
    static let releasePublicKey = value("StellaLauncherReleasePublicKey", "")
    static let appReleasePublicKey = value("StellaAppReleasePublicKey", "")
}

enum Pins {
    struct Asset {
        let url: String
        let sha256: String
        let member: String?
        var memberSha256: String? = nil
    }

    static var platformKey: String {
        #if arch(arm64)
        return "darwin-arm64"
        #else
        return "darwin-x64"
        #endif
    }

    static let bunVersion = "1.4.6"
    static let bun: [String: Asset] = [
        "darwin-arm64": Asset(
            url: "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1/bun-darwin-aarch64.zip",
            sha256: "70876f382f09c1e37c56c3af517956a9b1e31262f08fa45f5a243bab197f8461",
            member: "bun-darwin-aarch64/bun",
            memberSha256: "2699d753304cbe65daf728e84ba4352caee536c353f149102ff2f79089ac6151"),
        "darwin-x64": Asset(
            url: "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1/bun-darwin-x64.zip",
            sha256: "173e50d516b8b8c2ea040c126117258cf2eb3d8c0d9b1c98cd02181ece7ab1de",
            member: "bun-darwin-x64/bun",
            memberSha256: "d5ba1ed0aab04121c42202efb982d4d02d95a89ce008f312cc9eb9aaf698de6c"),
    ]

    static let gitVersion = "2.53.0"
    static let git: [String: Asset] = [
        "darwin-arm64": Asset(
            url: "\(Deployment.releasesURL)/git-runtime/objects/40b8edd68fa4f93cd150009a4de58aa94a41c714f848404d6de1b9ee6d3e8107.tar.gz",
            sha256: "40b8edd68fa4f93cd150009a4de58aa94a41c714f848404d6de1b9ee6d3e8107",
            member: nil),
        "darwin-x64": Asset(
            url: "\(Deployment.releasesURL)/git-runtime/objects/62b488592a272a3e5b4435351b085839227b6c6b781d7a883dfa89427a6ffd66.tar.gz",
            sha256: "62b488592a272a3e5b4435351b085839227b6c6b781d7a883dfa89427a6ffd66",
            member: nil),
    ]

    static let defaultBackendURL = Deployment.backendURL
    static let upstreamBranch = "main"
    static let upstreamRemoteName = "stella-upstream"
}

enum UpstreamChannel {
    static let legacy = "main"
    static let rune = "rune"
    static let env = "STELLA_LAUNCHER_UPSTREAM_BRANCH"

    static let reprobeSeconds: TimeInterval = 600
    private static let lock = NSLock()
    private static var noRuneBranch: (backend: String, at: Date)?
    private static var logged: String?
    static var runeHere: () -> Bool = { true }
    static var backend: () -> String = { Pins.defaultBackendURL }

    private static func runeMissing(on backend: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let missing = noRuneBranch else { return false }
        if missing.backend == backend && Date().timeIntervalSince(missing.at) < reprobeSeconds { return true }
        noRuneBranch = nil
        return false
    }

    static var followable: String { runeHere() ? rune : legacy }

    static var followed: String {
        let here = runeHere()
        let missing = runeMissing(on: backend())
        lock.lock(); defer { lock.unlock() }
        let branch = !missing && here ? rune : legacy
        if logged != branch {
            log("upstream: following \(branch)")
            logged = branch
        }
        return branch
    }

    static func withFallback<T>(_ body: (String) throws -> T) throws -> T {
        let branch = followed
        do {
            return try body(branch)
        } catch {
            guard branch != legacy, isMissingBranch(error) else { throw error }
            let on = backend()
            log("upstream: no \(branch) branch yet at \(on); fetching \(legacy) (asks again in \(Int(reprobeSeconds / 60)) min)")
            lock.lock(); noRuneBranch = (on, Date()); lock.unlock()
            return try body(legacy)
        }
    }

    static func isMissingBranch(_ error: Error) -> Bool {
        let text = String(describing: error)
        return ["couldn't find remote ref", "not found in upstream", "Could not find remote branch", "no such ref was fetched"]
            .contains { text.contains($0) }
    }
}

final class Logger {
    static var shared: Logger?
    private let lock = NSLock()
    private let handle: FileHandle?
    private let formatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    init(url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        // O_APPEND: a launcher on trial and the one that started it write here at the same time.
        let fd = open(url.path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o644)
        handle = fd >= 0 ? FileHandle(fileDescriptor: fd, closeOnDealloc: true) : nil
    }

    func write(_ message: String) {
        let line = "\(formatter.string(from: Date())) \(message)\n"
        let data = Data(line.utf8)
        lock.lock()
        defer { lock.unlock() }
        try? handle?.write(contentsOf: data)
        FileHandle.standardError.write(data)
    }
}

func log(_ message: String) {
    Logger.shared?.write(message)
}

let logMaxBytes: off_t = 5 << 20
let logKeepBytes = 1 << 20
let logCheckEvery = 256 << 10

func trimLog(_ url: URL) {
    let fd = open(url.path, O_RDWR | O_APPEND | O_CLOEXEC)
    guard fd >= 0 else { return }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_size > logMaxBytes else { return }
    var tail = [UInt8](repeating: 0, count: logKeepBytes)
    let got = tail.withUnsafeMutableBytes { pread(fd, $0.baseAddress, logKeepBytes, info.st_size - off_t(logKeepBytes)) }
    guard got > 0 else { return }
    let from = tail[0..<got].firstIndex(of: UInt8(ascii: "\n")).map { $0 + 1 } ?? 0
    let stamp = ISO8601DateFormatter().string(from: Date())
    let marker = Array("===== \(stamp): trimmed to its newest lines (was \(info.st_size) bytes) =====\n".utf8)
    guard ftruncate(fd, 0) == 0 else { return }
    _ = marker.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
    _ = tail[from..<got].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
}

struct ShellResult {
    let code: Int32
    let stdout: String
    let stderr: String
    var stdoutBytes = Data()
}

enum Shell {
    static func run(
        _ executable: String,
        _ args: [String],
        cwd: URL? = nil,
        env: [String: String],
        outputFile: URL? = nil,
        timeout: TimeInterval? = nil
    ) throws -> ShellResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = args
        if let cwd { process.currentDirectoryURL = cwd }
        process.environment = env
        let qos = Thread.current.qualityOfService
        if qos == .utility || qos == .background { process.qualityOfService = qos }
        process.standardInput = FileHandle.nullDevice

        if let outputFile {
            if !FileManager.default.fileExists(atPath: outputFile.path) {
                FileManager.default.createFile(atPath: outputFile.path, contents: nil)
            }
            let handle = try FileHandle(forWritingTo: outputFile)
            _ = try? handle.seekToEnd()
            let header = "\n$ \(executable) \(args.joined(separator: " "))\n"
            try? handle.write(contentsOf: Data(header.utf8))
            process.standardOutput = handle
            process.standardError = handle
            try process.run()
            let timedOut = killAfter(timeout, process)
            process.waitUntilExit()
            try? handle.close()
            if timedOut.value {
                throw LauncherError("\(URL(fileURLWithPath: executable).lastPathComponent) \(args.first ?? "") timed out after \(Int(timeout ?? 0))s.")
            }
            return ShellResult(code: process.terminationStatus, stdout: "", stderr: tail(of: outputFile, bytes: 4000))
        }

        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        var outData = Data()
        var errData = Data()
        let group = DispatchGroup()
        try process.run()
        let timedOut = killAfter(timeout, process)
        group.enter()
        DispatchQueue.global().async {
            outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }
        group.enter()
        DispatchQueue.global().async {
            errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }
        process.waitUntilExit()
        group.wait()
        if timedOut.value {
            throw LauncherError("\(URL(fileURLWithPath: executable).lastPathComponent) \(args.first ?? "") timed out after \(Int(timeout ?? 0))s.")
        }
        return ShellResult(
            code: process.terminationStatus,
            stdout: String(decoding: outData, as: UTF8.self),
            stderr: String(decoding: errData, as: UTF8.self),
            stdoutBytes: outData)
    }

    final class Flag { var value = false }

    private static func killAfter(_ timeout: TimeInterval?, _ process: Process) -> Flag {
        let flag = Flag()
        guard let timeout else { return flag }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
            guard process.isRunning else { return }
            flag.value = true
            log("shell: \(process.executableURL?.lastPathComponent ?? "?") exceeded \(Int(timeout))s; killing its process tree")
            killTree(process.processIdentifier)
        }
        return flag
    }

    static func killTree(_ pid: pid_t) {
        if let children = try? run("/usr/bin/pgrep", ["-P", String(pid)], env: [:]) {
            for line in children.stdout.split(separator: "\n") {
                if let child = pid_t(line.trimmingCharacters(in: .whitespaces)) { killTree(child) }
            }
        }
        kill(pid, SIGKILL)
    }

    static func tail(of url: URL, bytes: Int) -> String {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return "" }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        let start = size > UInt64(bytes) ? size - UInt64(bytes) : 0
        try? handle.seek(toOffset: start)
        let data = (try? handle.readToEnd()) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }
}

enum RetryKind {
    case network
    case bundle
}

struct RetryableError: Error, CustomStringConvertible {
    let kind: RetryKind
    let description: String
    var url: URL? = nil
}

enum Net {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 30 * 60
        return URLSession(configuration: config)
    }()

    private static let receivedLock = NSLock()
    private static var receivedBytes: Int64 = 0
    static var received: Int64 {
        receivedLock.lock(); defer { receivedLock.unlock() }
        return receivedBytes
    }
    fileprivate static func count(_ bytes: Int) {
        receivedLock.lock(); receivedBytes += Int64(bytes); receivedLock.unlock()
    }

    static func retryableStatus(_ status: Int) -> Bool { status == 408 || status == 429 || (500...599).contains(status) }

    static func retryKind(_ error: Error) -> RetryKind? {
        if let retry = error as? RetryableError { return retry.kind }
        let ns = error as NSError
        guard ns.domain == NSURLErrorDomain else { return nil }
        switch URLError.Code(rawValue: ns.code) {
        case .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost, .cannotConnectToHost,
             .dnsLookupFailed, .internationalRoamingOff, .callIsActive, .dataNotAllowed:
            return .network
        default:
            return nil
        }
    }

    static func outputTransient(_ text: String) -> Bool {
        let permanent = [
            "Authentication failed", "could not read Username", "returned error: 401", "returned error: 403",
            "returned error: 404", "HTTP 401", "HTTP 403", "HTTP 404", "certificate", "No space left", "ENOSPC",
            "Permission denied", "EACCES", "Read-only file system", "EROFS",
        ]
        let transient = [
            "Could not resolve host", "Couldn't resolve host", "Temporary failure in name resolution",
            "nodename nor servname provided", "Failed to connect", "Could not connect", "Connection refused",
            "Connection reset", "Connection timed out", "Operation timed out", "Timeout was reached",
            "Operation too slow", "Network is unreachable", "No route to host", "early EOF", "unexpected disconnect",
            "The remote end hung up unexpectedly", "transfer closed", "Empty reply from server", "Recv failure",
            "Send failure", "SSL_ERROR_SYSCALL", "LibreSSL SSL_read", "RPC failed", "returned error: 408",
            "returned error: 429", "returned error: 5", "ConnectionRefused", "ConnectionClosed", "ConnectionReset",
            "FailedToOpenSocket", "NetworkUnreachable", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND",
            "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "fetch failed",
        ]
        if permanent.contains(where: { text.contains($0) }) { return false }
        return transient.contains { text.contains($0) }
    }

    static func fetch(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let semaphore = DispatchSemaphore(value: 0)
        var result: Result<(Data, HTTPURLResponse), Error> = .failure(LauncherError("No response."))
        session.dataTask(with: request) { data, response, error in
            if let error {
                result = .failure(error)
            } else if let http = response as? HTTPURLResponse {
                result = .success((data ?? Data(), http))
            }
            semaphore.signal()
        }.resume()
        semaphore.wait()
        do {
            return try result.get()
        } catch {
            guard retryKind(error) == .network else { throw error }
            throw RetryableError(kind: .network, description: "\(request.url?.host ?? "?"): \(error.localizedDescription)",
                                 url: request.url)
        }
    }

    static func fetchOK(_ request: URLRequest, what: String, announced: Bool) throws -> Data {
        let (data, response) = try fetch(request)
        let status = response.statusCode
        guard status == 200 else {
            let message = "\(what) returned HTTP \(status)."
            if retryableStatus(status) { throw RetryableError(kind: .network, description: message, url: request.url) }
            if announced && (status == 404 || status == 410) {
                throw RetryableError(kind: .bundle, description: message, url: request.url)
            }
            throw LauncherError(message)
        }
        return data
    }

    static func reachable(_ url: URL?) -> Bool {
        let fallback = URL(string: Pins.defaultBackendURL)
        guard let target = url ?? fallback, let scheme = target.scheme, scheme == "https" || scheme == "http",
              let host = target.host else { return true }
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.port = target.port
        components.path = "/"
        guard let origin = components.url else { return true }
        var request = URLRequest(url: origin, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = "HEAD"
        let semaphore = DispatchSemaphore(value: 0)
        var answered = false
        probeSession.dataTask(with: request) { _, response, _ in
            answered = response is HTTPURLResponse
            semaphore.signal()
        }.resume()
        _ = semaphore.wait(timeout: .now() + 15)
        return answered
    }

    private static let probeSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 10
        return URLSession(configuration: config)
    }()

    static var mirrorBase: String? {
        let raw = ProcessInfo.processInfo.environment["STELLA_LAUNCHER_MIRROR_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if raw == "off" { return nil }
        let base = raw.isEmpty ? Deployment.releasesURL : raw
        return base.hasSuffix("/") ? String(base.dropLast()) : base
    }

    static func download(_ url: URL, to destination: URL, sha256 expected: String, waits: Bool = true) throws {
        if FileManager.default.fileExists(atPath: destination.path),
           (try? sha256File(destination)) == expected.lowercased() {
            return
        }
        let github = "https://github.com/"
        var sources = [url]
        if url.absoluteString.hasPrefix(github), let base = mirrorBase,
           let mirror = URL(string: "\(base)/runtimes/github/" + url.absoluteString.dropFirst(github.count)) {
            sources.insert(mirror, at: 0)
        }
        var lastError: Error = LauncherError("Download of \(url.absoluteString) failed.")
        for pause in (waits ? [0, 5, 15, 30] : [0]) as [UInt32] {
            if pause > 0 {
                log("install: download failed (\(lastError)); trying again in \(pause)s")
                sleep(pause)
            }
            var retry: RetryableError?
            for source in sources {
                do {
                    let started = Date()
                    try downloadOnce(source, to: destination, sha256: expected)
                    let size = ((try? FileManager.default.attributesOfItem(atPath: destination.path)[.size]) as? NSNumber)?.intValue ?? 0
                    log("install: \(destination.lastPathComponent) from \(source.host ?? "?") (\(size / 1_000_000) MB, sha256 checked) in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
                    return
                } catch {
                    lastError = error
                    let kind = retryKind(error)
                    log("install: \(source.absoluteString): \(error)\(kind == .network ? " (network)" : kind == .bundle ? " (missing or damaged)" : "")")
                    if let found = error as? RetryableError, retry == nil || (found.kind == .network && retry?.kind != .network) {
                        retry = found
                    }
                }
            }
            if let retry { lastError = retry }
        }
        throw lastError
    }

    private static func fileSize(_ url: URL) -> UInt64 {
        ((try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? NSNumber)?.uint64Value ?? 0
    }

    private static func downloadOnce(_ url: URL, to destination: URL, sha256 expected: String) throws {
        let fm = FileManager.default
        let staging = destination.appendingPathExtension("download")
        let want = expected.lowercased()
        for _ in 0..<2 {
            let have = fileSize(staging)
            if have > 0 {
                if (try? sha256File(staging)) == want {
                    log("install: \(staging.lastPathComponent) was already whole (\(have) bytes)")
                    try place(staging, at: destination)
                    return
                }
                log("install: resuming \(url.absoluteString) at \(have) bytes")
            } else {
                try? fm.removeItem(at: staging)
            }
            let outcome: Transfer.Outcome
            do {
                outcome = try Transfer(url: url, staging: staging, offset: have).run()
            } catch {
                if retryKind(error) != .network { try? fm.removeItem(at: staging) }
                throw error
            }
            if outcome == .rangeRefused {
                log("install: \(url.absoluteString) can't continue from \(have) bytes; starting it over")
                try? fm.removeItem(at: staging)
                continue
            }
            let actual = try sha256File(staging)
            if actual == want {
                try place(staging, at: destination)
                return
            }
            try? fm.removeItem(at: staging)
            if have > 0 && outcome == .resumed {
                log("install: \(url.absoluteString) did not check out after resuming at \(have) bytes; downloading it again")
                continue
            }
            throw RetryableError(kind: .bundle,
                                 description: "Checksum mismatch for \(url.lastPathComponent): expected \(expected), got \(actual).",
                                 url: url)
        }
        throw RetryableError(kind: .bundle, description: "Download of \(url.absoluteString) could not complete.", url: url)
    }

    private static func place(_ staging: URL, at destination: URL) throws {
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: staging, to: destination)
    }

    private final class Transfer: NSObject, URLSessionDataDelegate {
        enum Outcome { case fresh, resumed, rangeRefused }

        let url: URL
        let staging: URL
        let offset: UInt64
        private var handle: FileHandle?
        private var failure: Error?
        private var outcome = Outcome.fresh
        private let done = DispatchSemaphore(value: 0)

        init(url: URL, staging: URL, offset: UInt64) {
            self.url = url
            self.staging = staging
            self.offset = offset
        }

        func run() throws -> Outcome {
            if !FileManager.default.fileExists(atPath: staging.path) {
                guard FileManager.default.createFile(atPath: staging.path, contents: nil) else {
                    throw LauncherError("Could not create \(staging.path).")
                }
            }
            handle = try FileHandle(forWritingTo: staging)
            defer { try? handle?.close() }
            let config = URLSessionConfiguration.ephemeral
            // No bytes for this long ends the transfer (Wi-Fi gone without a reset); it resumes.
            config.timeoutIntervalForRequest = 60
            config.timeoutIntervalForResource = 30 * 60
            let queue = OperationQueue()
            queue.maxConcurrentOperationCount = 1
            let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
            var request = URLRequest(url: url)
            // Byte for byte as stored, so a Range lines up with what is on disk.
            request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
            if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
            session.dataTask(with: request).resume()
            done.wait()
            session.finishTasksAndInvalidate()
            if let failure { throw failure }
            return outcome
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            guard let http = response as? HTTPURLResponse, let handle else {
                failure = LauncherError("Download of \(url.absoluteString) failed (no HTTP response).")
                completionHandler(.cancel)
                return
            }
            let status = http.statusCode
            do {
                if status == 206 && offset > 0 {
                    let range = http.value(forHTTPHeaderField: "Content-Range") ?? ""
                    guard Transfer.rangeStart(range) == offset else {
                        log("install: \(url.absoluteString) answered Range \(offset)- with \"\(range)\"")
                        outcome = .rangeRefused
                        completionHandler(.cancel)
                        return
                    }
                    try handle.truncate(atOffset: offset)
                    try handle.seek(toOffset: offset)
                    outcome = .resumed
                    completionHandler(.allow)
                    return
                }
                if status == 200 {
                    if offset > 0 { log("install: \(url.absoluteString) ignored the Range; starting it over") }
                    try handle.truncate(atOffset: 0)
                    try handle.seek(toOffset: 0)
                    outcome = .fresh
                    completionHandler(.allow)
                    return
                }
            } catch {
                failure = error
                completionHandler(.cancel)
                return
            }
            if offset > 0 && status == 416 {
                outcome = .rangeRefused
                completionHandler(.cancel)
                return
            }
            let message = "Download of \(url.absoluteString) failed (HTTP \(status))."
            if Net.retryableStatus(status) {
                failure = RetryableError(kind: .network, description: message, url: url)
            } else if status == 404 || status == 410 {
                failure = RetryableError(kind: .bundle, description: message, url: url)
            } else {
                failure = LauncherError(message)
            }
            completionHandler(.cancel)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard failure == nil, let handle else { return }
            do {
                try handle.write(contentsOf: data)
                Net.count(data.count)
            } catch {
                failure = error
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if failure == nil, outcome != .rangeRefused, let error {
                failure = Net.retryKind(error) == .network
                    ? RetryableError(kind: .network, description: "Download of \(url.absoluteString) failed: \(error.localizedDescription)", url: url)
                    : error
            }
            done.signal()
        }

        static func rangeStart(_ header: String) -> UInt64? {
            let trimmed = header.trimmingCharacters(in: .whitespaces)
            guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
            let spec = trimmed.dropFirst("bytes ".count)
            guard let dash = spec.firstIndex(of: "-") else { return nil }
            return UInt64(spec[..<dash].trimmingCharacters(in: .whitespaces))
        }
    }
}

final class NetWait {
    static let delays: [TimeInterval] = [2, 5, 10, 20, 40, 60]
    static let bundleTries = 6

    private let budget: TimeInterval
    private let progress: () -> String
    private let stop: () -> Bool
    private let waiting: (RetryKind?) -> Void
    private var since: Date?
    private var mark = ""
    private var round = 0
    private var bundleTried = 0

    init(budget: TimeInterval, progress: @escaping () -> String, stop: @escaping () -> Bool = { false },
         waiting: @escaping (RetryKind?) -> Void) {
        self.budget = budget
        self.progress = progress
        self.stop = stop
        self.waiting = waiting
    }

    func wait(_ error: RetryableError) -> Bool {
        if error.kind == .bundle {
            bundleTried += 1
            guard bundleTried <= Self.bundleTries else {
                log("net: still missing or damaged after \(Self.bundleTries) tries; giving up: \(error)")
                return false
            }
            let delay = Self.delays[min(bundleTried - 1, Self.delays.count - 1)]
            waiting(.bundle)
            defer { waiting(nil) }
            log("net: \(error); fetching it again in \(Int(delay))s (try \(bundleTried) of \(Self.bundleTries))")
            return pause(delay)
        }
        let now = Date()
        let current = progress()
        if since == nil || current != mark {
            if since != nil { log("net: progress since the last try; waiting starts over") }
            since = now
            mark = current
            round = 0
        }
        guard let since, now.timeIntervalSince(since) < budget else {
            log("net: no progress for \(Int(now.timeIntervalSince(self.since ?? now)))s; giving up: \(error)")
            return false
        }
        waiting(.network)
        defer { waiting(nil) }
        while true {
            let delay = Self.delays[min(round, Self.delays.count - 1)]
            round += 1
            log("net: \(error); waiting \(Int(delay))s for the connection (try \(round))")
            guard pause(min(delay, max(1, budget - Date().timeIntervalSince(since)))) else {
                log("net: stopped waiting for the connection")
                return false
            }
            if Net.reachable(error.url) {
                log("net: the network answers again; trying again")
                return true
            }
            if Date().timeIntervalSince(since) >= budget {
                log("net: no connection for \(Int(Date().timeIntervalSince(since)))s; giving up: \(error)")
                return false
            }
        }
    }

    private func pause(_ seconds: TimeInterval) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if stop() { return false }
            Thread.sleep(forTimeInterval: min(0.25, max(0, until.timeIntervalSinceNow)))
        }
        return !stop()
    }
}

func sha256File(_ url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty {
        hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

struct LauncherState: Codable {
    var bunLockHash: String?
    var preparedHead: String?
    var installedAt: String?
    var bundleCommit: String?
    var bundleHistory: String?
    var bundleHistorySha256: String?
    var bundleReadyAt: String?
    var bundleTree: String?
    var bundleBranch: String?

    static func load(_ paths: LauncherPaths) -> LauncherState {
        guard let data = try? Data(contentsOf: paths.stateFile),
              let state = try? JSONDecoder().decode(LauncherState.self, from: data)
        else { return LauncherState() }
        return state
    }

    func save(_ paths: LauncherPaths) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(self) else { return }
        try? data.write(to: paths.stateFile, options: .atomic)
    }
}

final class StateStore {
    private let lock = NSLock()
    private var state: LauncherState

    init(_ state: LauncherState) { self.state = state }

    var current: LauncherState {
        lock.lock()
        defer { lock.unlock() }
        return state
    }

    func replace(_ next: LauncherState) {
        lock.lock()
        state = next
        lock.unlock()
    }

    func update(_ paths: LauncherPaths, _ change: (inout LauncherState) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        change(&state)
        state.save(paths)
    }

    func forgetDeps(_ paths: LauncherPaths) {
        update(paths) {
            $0.bunLockHash = nil
            $0.preparedHead = nil
        }
    }

    func forgetDepsIfLockMoved(_ paths: LauncherPaths) {
        guard let known = current.bunLockHash else { return }
        if (try? sha256File(paths.app.appendingPathComponent("bun.lock"))) == known { return }
        log("prepare: bun.lock moved, so the installed dependencies no longer count")
        forgetDeps(paths)
    }
}
