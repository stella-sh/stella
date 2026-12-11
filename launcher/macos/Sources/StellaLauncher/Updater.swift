import AppKit
import Darwin
import Foundation
import LauncherUI
import Security

enum InstanceLock {
    private static var fd: Int32 = -1

    static var descriptor: Int32 { fd }

    /// A launcher on trial holds the lock its parent handed it: flock on that same open file
    /// succeeds at once, so the root never has no launcher holding it.
    static func adopt(_ descriptor: Int32) {
        fd = descriptor
    }

    static func acquire(_ url: URL, wait: TimeInterval) -> Bool {
        if fd < 0 { fd = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600) }
        guard fd >= 0 else { return false }
        let deadline = Date().addingTimeInterval(wait)
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            if Date() >= deadline { return false }
            usleep(100_000)
        }
        return true
    }

    static func release() {
        if fd >= 0 { flock(fd, LOCK_UN) }
    }
}

final class LauncherUpdater {
    static let defaultBase = "\(Deployment.releasesURL)/launcher/stable"
    static let asset = "Stella-macos.zip"
    static let requirement =
        "anchor apple generic and certificate leaf[subject.OU] = \"\(Deployment.appleTeamID)\" and identifier \"com.stella.launcher\""
    static let interval: TimeInterval = 6 * 60 * 60
    static let retryInterval: TimeInterval = 60 * 60

    static var ownVersion: Int {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
            .flatMap { Int($0.trimmingCharacters(in: .whitespaces)) } ?? 0
    }

    private let paths: LauncherPaths
    private let base: String?
    private let selfTest: Bool
    private let checkInterval: TimeInterval
    private let requirement: String
    private let queue = DispatchQueue(label: "launcher-update", qos: .utility)
    private let lock = NSLock()
    private var staged: Int?
    private var stopped = false
    private let firstCheck = DispatchGroup()
    private var firstOutcome: CheckOutcome?
    private var progressHandler: ((String, Double, Double) -> Void)?
    private var lastProgress: (String, Double, Double)?
    private let installed: URL
    private var trialSocket: Int32 = -1
    /// Set (under lock) from the moment trial() picks the candidate until it has started it or let it go,
    /// so stage() can't put another bundle in its place while it is checked and started.
    private var trialClaimed = false
    private var onTrialLocked: Bool { trialSocket >= 0 || trialClaimed }
    private var forwardedLinks: [String] = []
    private var deferredStart = false
    var standBy: (() -> Void)?
    static let trialAttempts = 2

    enum CheckOutcome {
        case off
        case current
        case staged(Int)
        case failed(String)
        case timedOut
    }

    private var work: URL { paths.root.appendingPathComponent("launcher-update") }
    private var previousDir: URL { paths.root.appendingPathComponent("launcher-previous") }
    var holdFile: URL { paths.root.appendingPathComponent("launcher-handover-hold.json") }

    init(paths: LauncherPaths, selfTest: Bool) {
        self.paths = paths
        self.selfTest = selfTest
        installed = LauncherTrial.installed ?? Bundle.main.bundleURL
        checkInterval = max(5, Options.seconds("STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS", Self.interval))
        let env = ProcessInfo.processInfo.environment
        let override = (env["STELLA_LAUNCHER_UPDATE_URL"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !override.isEmpty {
            base = override.hasSuffix("/") ? String(override.dropLast()) : override
            let testRequirement = (env["STELLA_LAUNCHER_UPDATE_REQUIREMENT"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            requirement = testRequirement.isEmpty ? Self.requirement : testRequirement
        } else {
            base = Self.ownVersion == 0 || selfTest || paths.isolated ? nil : Self.defaultBase
            requirement = Self.requirement
        }
    }

    var stagedVersion: Int? {
        lock.lock()
        defer { lock.unlock() }
        return staged
    }

    var updatesOn: Bool { base != nil && !stopped }

    private var candidateBundle: URL {
        installed.deletingLastPathComponent()
            .appendingPathComponent(".\(installed.deletingPathExtension().lastPathComponent)-candidate.app")
    }

    static func bundleVersion(_ bundle: URL) -> Int {
        let plist = bundle.appendingPathComponent("Contents/Info.plist")
        return (NSDictionary(contentsOf: plist)?["CFBundleVersion"] as? String)
            .flatMap { Int($0.trimmingCharacters(in: .whitespaces)) } ?? 0
    }

    var stagedOnDisk: Int? { pending()?.version }

    private func pending() -> (version: Int, candidate: Bool)? {
        guard Self.ownVersion > 0, !selfTest, !LauncherTrial.pending else { return nil }
        lock.lock()
        defer { lock.unlock() }
        let onDisk = Self.bundleVersion(installed)
        // A candidate that fails the provenance check is never offered, whether or not removing it worked;
        // one claimed for a trial isn't offered again (or cleaned up) until the trial has let it go.
        let trusted = !onTrialLocked && candidateTrustedLocked()
        let candidate = trusted ? Self.bundleVersion(candidateBundle) : 0
        if candidate > 0, !onTrialLocked,
           candidate <= max(Self.ownVersion, onDisk) || candidate == TrialRecord.read(paths.root).refused {
            try? FileManager.default.removeItem(at: candidateBundle)
            log("update: removed launcher \(candidate) waiting beside \(installed.lastPathComponent): refused here or no newer")
            if staged == candidate { staged = nil }
            return onDisk > Self.ownVersion ? (onDisk, false) : nil
        }
        if candidate > max(Self.ownVersion, onDisk) { return (candidate, true) }
        return onDisk > Self.ownVersion ? (onDisk, false) : nil
    }

    func checkNow(timeout: TimeInterval, progress: @escaping (String, Double, Double) -> Void) -> CheckOutcome {
        guard base != nil, !LauncherTrial.pending else { return .off }
        lock.lock()
        progressHandler = progress
        lock.unlock()
        let done = DispatchSemaphore(value: 0)
        var outcome: CheckOutcome = .timedOut
        queue.async { [self] in
            let result = check()
            lock.lock()
            outcome = result
            lastProgress = nil
            lock.unlock()
            done.signal()
        }
        let finished = done.wait(timeout: .now() + timeout) == .success
        lock.lock()
        progressHandler = nil
        let result = finished ? outcome : .timedOut
        lock.unlock()
        return result
    }

    func start() {
        guard let base else {
            log("update: off (version \(Self.ownVersion))")
            return
        }
        if LauncherTrial.pending {
            lock.lock()
            deferredStart = true
            lock.unlock()
            log("update: on trial; checking once Stella is ready")
            return
        }
        let delay = Options.seconds("STELLA_LAUNCHER_UPDATE_DELAY_SECONDS", 0)
        log("update: version \(Self.ownVersion); checking \(base) in \(Int(delay))s, then every \(Int(checkInterval))s")
        firstCheck.enter()
        schedule(after: delay)
    }

    func waitForFirstCheck(timeout: TimeInterval, progress: @escaping (String, Double, Double) -> Void) -> CheckOutcome {
        guard base != nil else { return .off }
        lock.lock()
        if deferredStart {
            lock.unlock()
            return .off
        }
        let replay = lastProgress
        progressHandler = progress
        lock.unlock()
        if let replay { progress(replay.0, replay.1, replay.2) }
        let finished = firstCheck.wait(timeout: .now() + timeout) == .success
        lock.lock()
        progressHandler = nil
        let outcome = firstOutcome
        lock.unlock()
        guard finished, let outcome else { return .timedOut }
        if case .current = outcome, let staged = stagedVersion { return .staged(staged) }
        return outcome
    }

    private func report(_ status: String, _ from: Double, _ to: Double) {
        lock.lock()
        lastProgress = (status, from, to)
        let handler = progressHandler
        lock.unlock()
        handler?(status, from, to)
    }

    func startedSuccessfully() {
        queue.async { [self] in
            let prefix = ".\(installed.deletingPathExtension().lastPathComponent)-update-"
            let folder = installed.deletingLastPathComponent()
            for name in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
            where name.hasPrefix(prefix) && name.hasSuffix(".app") {
                if (try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))) != nil {
                    log("update: removed \(name), left by an update that stopped part way")
                }
            }
        }
    }

    private func schedule(after delay: TimeInterval) {
        queue.asyncAfter(wallDeadline: .now() + delay) { [self] in
            let outcome = check()
            lock.lock()
            let first = firstOutcome == nil
            if first { firstOutcome = outcome }
            lastProgress = nil
            lock.unlock()
            if first { firstCheck.leave() }
            if case .failed = outcome {
                if !stopped { schedule(after: min(checkInterval, Self.retryInterval)) }
            } else if !stopped {
                schedule(after: checkInterval)
            }
        }
    }

    private func check() -> CheckOutcome {
        guard let base else { return .off }
        let fm = FileManager.default
        let bundle = installed
        guard Bundle.main.bundleURL.pathExtension == "app", bundle.pathExtension == "app" else {
            log("update: not running from an app bundle (\(bundle.path)); not updating")
            stopped = true
            return .off
        }
        guard fm.isWritableFile(atPath: bundle.path),
              fm.isWritableFile(atPath: bundle.deletingLastPathComponent().path)
        else {
            log("update: \(bundle.path) is not writable; not updating this run")
            stopped = true
            return .off
        }

        if trialRunning {
            return .failed("a launcher is on trial")
        }
        log("update: checking")
        do {
            let latest = try fetchVersion(base)
            let current = max(Self.ownVersion, stagedVersion ?? 0, stagedOnDisk ?? 0)
            guard latest > current else {
                log("update: up to date (latest \(latest), have \(current))")
                if !Deployment.releasePublicKey.isEmpty, !releaseRatcheted,
                   let (status, sums) = try? fetchRaw("\(base)/SHA256SUMS"), status == 200 {
                    try? checkReleaseSignature(base, version: latest, sums: sums, enforcing: false)
                }
                return .current
            }
            if latest == TrialRecord.read(paths.root).refused {
                log("update: \(latest) failed its trial here; waiting for a newer launcher")
                return .current
            }
            log("update: \(latest) available")
            report("Downloading update…", 0.05, 0.6)
            try? fm.removeItem(at: work)
            try fm.createDirectory(at: work, withIntermediateDirectories: true)
            defer { try? fm.removeItem(at: work) }

            let (sumsStatus, sums) = try fetchRaw("\(base)/SHA256SUMS")
            guard sumsStatus == 200 else { throw LauncherError("HTTP \(sumsStatus) for SHA256SUMS") }
            try checkReleaseSignature(base, version: latest, sums: sums, enforcing: true)
            let sha = try expectedSHA(String(decoding: sums, as: UTF8.self))
            guard let zipURL = URL(string: "\(base)/\(Self.asset)") else { throw LauncherError("bad update URL") }
            let zip = work.appendingPathComponent(Self.asset)
            try Net.download(zipURL, to: zip, sha256: sha)
            log("update: downloaded \(latest) (sha256 \(sha.prefix(12)))")
            report("Setting things up…", 0.6, 0.85)
            let unpacked = work.appendingPathComponent("unpacked")
            let unzip = try Shell.run("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path], env: Self.toolEnv, timeout: 300)
            guard unzip.code == 0 else { throw LauncherError("could not unpack \(Self.asset): \(Self.trim(unzip.stderr))") }
            let app = unpacked.appendingPathComponent("Stella.app")
            guard fm.fileExists(atPath: app.path) else { throw LauncherError("\(Self.asset) has no Stella.app") }

            try verify(app, version: latest)
            log("update: verified \(latest)")
            report("Finishing up…", 0.85, 0.95)
            try stage(app, version: latest)
            log("update: staged \(latest) at \(candidateBundle.path); it replaces \(bundle.lastPathComponent) once it has started Stella")
            return .staged(latest)
        } catch let error as StageRefused {
            log("update: \(error.description); not updating this run")
            stopped = true
            return .failed(error.description)
        } catch {
            log("update: failed: \(error)")
            return .failed("\(error)")
        }
    }

    private func fetchVersion(_ base: String) throws -> Int {
        let text = try fetchText("\(base)/VERSION")
        guard let version = Self.releaseVersion(text) else {
            throw LauncherError("VERSION is not a build number: \(text.prefix(40))")
        }
        return version
    }

    /// A published VERSION as scripts/sign-launcher-release.ts writes and signs it: a decimal build number
    /// from 1 to 2147483647 with no sign or leading zero (every launcher reads it as a 32-bit build number),
    /// around which only whitespace may sit.
    static func releaseVersion(_ text: String) -> Int? {
        let digits = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...10).contains(digits.utf8.count), digits.utf8.first != UInt8(ascii: "0"),
              digits.utf8.allSatisfy({ $0 >= UInt8(ascii: "0") && $0 <= UInt8(ascii: "9") }),
              let version = Int(digits), version <= Int(Int32.max)
        else { return nil }
        return version
    }

    private var releaseRatchet: URL { paths.root.appendingPathComponent(SPQ_RELEASE_RATCHET_FILE) }
    /// A record that can't be read counts as ratcheted.
    private var releaseRatcheted: Bool {
        var info = stat()
        if stat(releaseRatchet.path, &info) == 0 { return true }
        return errno != ENOENT
    }
    private var candidateProvenance: URL { paths.root.appendingPathComponent("launcher-candidate-hybrid") }
    private var stagingHybrid = false

    /// The release's hybrid signature (pq/stella_pq.h) on top of the Apple signature check. Once one
    /// verifies here this install records it; from then on (enforcing) a release without a valid one is
    /// refused, and before that a release that doesn't publish one is left to the Apple check alone.
    private func checkReleaseSignature(_ base: String, version: Int, sums: Data, enforcing: Bool) throws {
        stagingHybrid = false
        guard let key = Data(base64Encoded: Deployment.releasePublicKey), !Deployment.releasePublicKey.isEmpty else {
            if !Deployment.releasePublicKey.isEmpty { throw LauncherError("the pinned release key is malformed") }
            if enforcing && releaseRatcheted {
                throw LauncherError("this launcher pins no post-quantum release key, which every release must be checked with here now")
            }
            return
        }
        let (status, body) = try fetchRaw("\(base)/\(SPQ_RELEASE_SIGNATURE_FILE)")
        if status == 404 || status == 410 {
            if enforcing && releaseRatcheted {
                throw LauncherError("\(version) has no post-quantum signature, which every release must have here now")
            }
            return
        }
        guard status == 200 else {
            if enforcing { throw LauncherError("HTTP \(status) for \(SPQ_RELEASE_SIGNATURE_FILE)") }
            return
        }
        let text = String(decoding: body, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        let signature = Data(base64Encoded: text) ?? Data()
        guard version > 0, let signedVersion = UInt64(exactly: version) else {
            throw LauncherError("\(version) is not a release build number")
        }
        let valid = key.withUnsafeBytes { k in
            sums.withUnsafeBytes { s in
                signature.withUnsafeBytes { g in
                    spq_release_verify(k.bindMemory(to: UInt8.self).baseAddress, k.count, signedVersion, s.baseAddress, s.count,
                                       g.bindMemory(to: UInt8.self).baseAddress, g.count) == 1
                }
            }
        }
        guard valid else {
            if enforcing { throw LauncherError("\(SPQ_RELEASE_SIGNATURE_FILE) does not verify against the pinned key") }
            log("update: \(SPQ_RELEASE_SIGNATURE_FILE) does not verify against the pinned key")
            return
        }
        if !releaseRatcheted {
            // Published under the lock a trial holds from its final check through posix_spawn, so the candidate
            // starts under the policy from either before or after this, never a mix. A candidate claimed for a
            // trial is cleaned up once the trial lets it go.
            lock.lock()
            do {
                try Data("\(SPQ_RELEASE_ALG)\n".utf8).write(to: releaseRatchet, options: .atomic)
            } catch {
                lock.unlock()
                if enforcing { throw LauncherError("could not record that releases need a post-quantum signature here: \(error.localizedDescription)") }
                log("update: could not record that releases need a post-quantum signature here: \(error.localizedDescription)")
                return
            }
            if !onTrialLocked { _ = candidateTrustedLocked() }
            lock.unlock()
            log("update: \(version) carries a valid post-quantum signature; releases without one are refused from now on")
        }
        stagingHybrid = true
    }

    private func fetchRaw(_ address: String) throws -> (Int, Data) {
        guard let url = URL(string: address) else { throw LauncherError("bad URL \(address)") }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, response) = try Net.fetch(request)
        return (response.statusCode, data)
    }

    private func expectedSHA(_ sums: String) throws -> String {
        for line in sums.split(whereSeparator: \.isNewline) {
            let fields = line.split(maxSplits: 1, whereSeparator: \.isWhitespace)
            guard fields.count == 2 else { continue }
            var name = fields[1].trimmingCharacters(in: .whitespaces)
            if name.hasPrefix("*") { name.removeFirst() }
            let hash = fields[0].lowercased()
            if name == Self.asset, hash.count == 64, hash.allSatisfy(\.isHexDigit) { return hash }
        }
        throw LauncherError("SHA256SUMS has no \(Self.asset)")
    }

    private func fetchText(_ address: String) throws -> String {
        guard let url = URL(string: address) else { throw LauncherError("bad URL \(address)") }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, response) = try Net.fetch(request)
        guard response.statusCode == 200 else { throw LauncherError("HTTP \(response.statusCode) for \(url.lastPathComponent)") }
        return String(decoding: data, as: UTF8.self)
    }

    private func verify(_ app: URL, version: Int) throws {
        let sign = try Shell.run(
            "/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=\(requirement)", app.path],
            env: Self.toolEnv, timeout: 120)
        guard sign.code == 0 else { throw LauncherError("signature check failed: \(Self.trim(sign.stderr))") }
        let executable = app.appendingPathComponent("Contents/MacOS/StellaLauncher")
        let probe = try Shell.run(executable.path, ["--version"], env: Self.toolEnv, timeout: 30)
        let reported = probe.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        guard probe.code == 0, reported == String(version) else {
            throw LauncherError("the new launcher's --version said \"\(reported.prefix(40))\" (exit \(probe.code)), expected \(version)")
        }
    }

    private struct StageRefused: Error, CustomStringConvertible {
        let description: String
    }

    private var trialRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return onTrialLocked
    }

    private func stage(_ app: URL, version: Int) throws {
        let fm = FileManager.default
        lock.lock()
        defer { lock.unlock() }
        guard !onTrialLocked else { throw LauncherError("a launcher is on trial") }
        let candidate = candidateBundle
        // The receipt goes first and comes back only once the verified bundle is in place, naming that
        // bundle's code identity: no receipt ever outlives or predates the bundle it vouches for.
        staged = nil
        if (try? fm.removeItem(at: candidateProvenance)) == nil, fm.fileExists(atPath: candidateProvenance.path) {
            throw StageRefused(description: "could not clear the record of how the last update was verified")
        }
        try? fm.removeItem(at: candidate)
        do {
            try fm.moveItem(at: app, to: candidate)
        } catch {
            throw StageRefused(description: "could not put the update beside \(installed.path): \(error.localizedDescription)")
        }
        if stagingHybrid {
            do {
                guard let identity = Self.codeIdentity(candidate) else { throw LauncherError("its code identity can't be read") }
                try Data("\(version) \(identity)\n".utf8).write(to: candidateProvenance, options: .atomic)
            } catch {
                try? fm.removeItem(at: candidate)
                throw StageRefused(description: "could not record how the update was verified: \(error.localizedDescription)")
            }
        }
        syncFolder(candidate.deletingLastPathComponent())
        staged = version
    }

    /// Once ratcheted, a launcher waiting beside the installed one runs only when it was staged from a
    /// release whose hybrid signature verified: launcher-candidate-hybrid holds its version and the code
    /// identity (CodeDirectory hash) of the bundle that was put in place. A record that names only a version
    /// (written before identities were kept) doesn't vouch for anything; that release is staged again.
    private func candidateTrustedLocked() -> Bool {
        let fm = FileManager.default
        if candidateVouchedLocked() { return true }
        try? fm.removeItem(at: candidateBundle)
        try? fm.removeItem(at: candidateProvenance)
        staged = nil
        log("update: removed the launcher waiting beside \(installed.lastPathComponent): it wasn't staged from a release with a valid post-quantum signature")
        return false
    }

    /// The check alone, removing nothing.
    private func candidateVouchedLocked() -> Bool {
        guard releaseRatcheted, FileManager.default.fileExists(atPath: candidateBundle.path) else { return true }
        let recorded = ((try? String(contentsOf: candidateProvenance, encoding: .utf8)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ")
        guard recorded.count == 2, Int(recorded[0]) == Self.bundleVersion(candidateBundle),
              let identity = Self.codeIdentity(candidateBundle)
        else { return false }
        return recorded[1] == Substring(identity)
    }

    /// The bundle's CodeDirectory hash (its signature's unique identity), as hex.
    static func codeIdentity(_ bundle: URL) -> String? {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code else { return nil }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: 0), &info) == errSecSuccess,
              let unique = (info as? [String: Any])?[kSecCodeInfoUnique as String] as? Data, !unique.isEmpty
        else { return nil }
        return unique.map { String(format: "%02x", $0) }.joined()
    }

    func handOver(to version: Int, hold: [String: Any]?, showWindow: Bool = false) -> Bool {
        guard let next = pending() else {
            log("update: launcher \(version) isn't waiting any more")
            return false
        }
        if next.candidate { return trial(version: next.version, hold: hold, showWindow: showWindow) }
        lock.lock()
        defer { lock.unlock() }
        log("update: handing over to \(next.version)")
        let bundle = installed
        var args = showWindow ? ["--start", "--show"] : ["--start"]
        if let hold, JSONSerialization.isValidJSONObject(hold),
           let data = try? JSONSerialization.data(withJSONObject: hold),
           (try? data.write(to: holdFile, options: .atomic)) != nil {
            args += ["--hold-window", holdFile.path]
        }
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = false
        config.addsToRecentItems = false
        config.arguments = args
        config.environment = ProcessInfo.processInfo.environment.filter { Self.handoverEnvironment.contains($0.key) }
        if let quiet = QuietRestart.current { config.environment[QuietRestart.environment] = quiet }

        InstanceLock.release()
        let opened = DispatchSemaphore(value: 0)
        var failure: Error?
        let links = OpenLinks.takeAll()
        let urls = links.compactMap(URL.init(string:))
        DispatchQueue.main.async {
            let done: (NSRunningApplication?, Error?) -> Void = { app, error in
                if let error {
                    failure = error
                } else if let app {
                    log("update: launcher \(version) started as pid \(app.processIdentifier)")
                }
                opened.signal()
            }
            if urls.isEmpty {
                NSWorkspace.shared.openApplication(at: bundle, configuration: config, completionHandler: done)
            } else {
                NSWorkspace.shared.open(urls, withApplicationAt: bundle, configuration: config, completionHandler: done)
            }
        }
        if opened.wait(timeout: .now() + 20) == .timedOut {
            failure = LauncherError("no answer from Launch Services within 20s")
        }
        if let failure {
            log("update: handover to \(version) failed: \(failure)")
            guard InstanceLock.acquire(paths.lockFile, wait: 0) else {
                log("update: the new launcher took the lock anyway; leaving Stella to it")
                return true
            }
            OpenLinks.requeue(links)
            try? FileManager.default.removeItem(at: holdFile)
            return false
        }
        Thread.sleep(forTimeInterval: 2)
        return true
    }

    private func trial(version: Int, hold: [String: Any]?, showWindow: Bool) -> Bool {
        let fm = FileManager.default
        let candidate = candidateBundle
        // Claim the candidate and check it again under the lock stage() takes: from here until it has been
        // started or let go, no update replaces it, so what runs is what passed the provenance check.
        lock.lock()
        guard !onTrialLocked else {
            lock.unlock()
            log("update: launcher \(version) is already being started")
            return false
        }
        guard candidateTrustedLocked(), Self.bundleVersion(candidate) == version else {
            lock.unlock()
            log("update: launcher \(version) isn't waiting beside \(installed.lastPathComponent) any more")
            return false
        }
        trialClaimed = true
        lock.unlock()
        defer {
            lock.lock()
            trialClaimed = false
            lock.unlock()
        }
        var record = TrialRecord.read(paths.root)
        if record.candidate != version {
            record.candidate = version
            record.attempts = 0
        }
        record.attempts += 1
        if record.attempts > Self.trialAttempts {
            log("update: launcher \(version) was started on trial \(record.attempts - 1) times without an answer; refusing it")
            refuse(version)
            return false
        }
        record.write(paths.root)

        let executable = candidate.appendingPathComponent("Contents/MacOS/StellaLauncher")
        let probe = try? Shell.run(executable.path, ["--version"], env: Self.toolEnv, timeout: 30)
        guard let probe, probe.code == 0, probe.stdout.trimmingCharacters(in: .whitespacesAndNewlines) == String(version) else {
            log("update: launcher \(version) beside \(installed.lastPathComponent) doesn't answer --version; removing it")
            lock.lock()
            try? fm.removeItem(at: candidate)
            if staged == version { staged = nil }
            lock.unlock()
            return false
        }

        var args = showWindow ? ["--start", "--show"] : ["--start"]
        if let hold, JSONSerialization.isValidJSONObject(hold),
           let data = try? JSONSerialization.data(withJSONObject: hold),
           (try? data.write(to: holdFile, options: .atomic)) != nil {
            args += ["--hold-window", holdFile.path]
        }

        var pair: [Int32] = [-1, -1]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else {
            log("update: socketpair: \(String(cString: strerror(errno))); starting the current version")
            return false
        }
        let mine = pair[0]
        _ = fcntl(mine, F_SETFD, FD_CLOEXEC)
        var nosig: Int32 = 1
        setsockopt(mine, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
        // Above the descriptors the child gets, so dup2 always copies (and clears close-on-exec).
        let theirs = fcntl(pair[1], F_DUPFD_CLOEXEC, 10)
        close(pair[1])
        let lockCopy = fcntl(InstanceLock.descriptor, F_DUPFD_CLOEXEC, 10)
        defer {
            close(theirs)
            if lockCopy >= 0 { close(lockCopy) }
        }
        guard theirs >= 0, lockCopy >= 0 else {
            log("update: could not pass the lock to launcher \(version); starting the current version")
            close(mine)
            return false
        }

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_addinherit_np(&actions, 1)
        posix_spawn_file_actions_addinherit_np(&actions, 2)
        posix_spawn_file_actions_adddup2(&actions, lockCopy, 3)
        posix_spawn_file_actions_adddup2(&actions, theirs, 4)
        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        var noSignals = sigset_t()
        sigemptyset(&noSignals)
        posix_spawnattr_setsigmask(&attr, &noSignals)
        var allSignals = sigset_t()
        sigfillset(&allSignals)
        posix_spawnattr_setsigdefault(&attr, &allSignals)
        posix_spawnattr_setpgroup(&attr, 0)
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETPGROUP))
        ElectronProcess.disclaimResponsibility(&attr)

        var env = ProcessInfo.processInfo.environment
        env[LauncherTrial.lockVariable] = "3"
        env[LauncherTrial.socketVariable] = "4"
        env[LauncherTrial.installedVariable] = installed.path
        env[QuietRestart.environment] = QuietRestart.current
        let sessions = ElectronProcess.sessionsValue()
        if !sessions.isEmpty { env[ElectronProcess.earlierSessionsVariable] = sessions }
        let argv = ([executable.path] + args).map { strdup($0) } + [nil]
        let envp = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer {
            argv.forEach { free($0) }
            envp.forEach { free($0) }
        }
        var child: pid_t = 0
        lock.lock()
        // The release policy as it stands when the candidate starts: a ratchet that took effect after the
        // claim applies here; its cleanup waits until the trial has let the candidate go.
        guard candidateVouchedLocked(), Self.bundleVersion(candidate) == version else {
            lock.unlock()
            log("update: launcher \(version) no longer passes the release checks here; starting the current version")
            close(mine)
            try? fm.removeItem(at: holdFile)
            return false
        }
        let status = posix_spawn(&child, executable.path, &actions, &attr, argv, envp)
        if status == 0 {
            trialSocket = mine
            forwardedLinks = []
        }
        lock.unlock()
        guard status == 0 else {
            log("update: could not start launcher \(version): \(String(cString: strerror(status))); starting the current version")
            close(mine)
            try? fm.removeItem(at: holdFile)
            return false
        }
        log("update: launcher \(version) started on trial as pid \(child); it replaces \(installed.lastPathComponent) once Stella is ready")
        for link in OpenLinks.takeAll() { _ = forwardLink(link) }
        standBy?()

        let timeout = Options.seconds("STELLA_LAUNCHER_TRIAL_TIMEOUT_SECONDS", 20 * 60)
        let deadline = Date().addingTimeInterval(timeout)
        var received = Data()
        var promoted = false
        var exited = false
        var waitStatus: Int32 = 0
        var closed = false
        var buffer = [UInt8](repeating: 0, count: 64)
        func drain() {
            while !closed {
                var pfd = pollfd(fd: mine, events: Int16(POLLIN), revents: 0)
                guard poll(&pfd, 1, 0) > 0 else { return }
                let count = read(mine, &buffer, buffer.count)
                if count <= 0 {
                    if count < 0, errno == EINTR { continue }
                    closed = true
                    return
                }
                received.append(contentsOf: buffer[0..<count])
            }
        }
        while true {
            if !closed {
                var pfd = pollfd(fd: mine, events: Int16(POLLIN), revents: 0)
                _ = poll(&pfd, 1, 250)
                drain()
            } else {
                usleep(250_000)
            }
            if String(decoding: received, as: UTF8.self).split(separator: "\n").contains("ready") {
                promoted = true
                break
            }
            if waitpid(child, &waitStatus, WNOHANG) == child {
                exited = true
                drain()
                promoted = String(decoding: received, as: UTF8.self).split(separator: "\n").contains("ready")
                break
            }
            if Date() >= deadline { break }
        }
        if promoted {
            log("update: launcher \(version) has Stella; this launcher (\(Self.ownVersion)) exits")
            return true
        }

        if exited {
            log("update: launcher \(version) on trial \(Self.describe(waitStatus)) before Stella was ready")
        } else {
            log("update: launcher \(version) on trial didn't get Stella ready within \(Int(timeout))s; stopping it")
            kill(child, SIGTERM)
            let stopBy = Date().addingTimeInterval(10)
            while waitpid(child, &waitStatus, WNOHANG) != child {
                if Date() >= stopBy {
                    kill(child, SIGKILL)
                    while waitpid(child, &waitStatus, 0) == -1 && errno == EINTR {}
                    break
                }
                usleep(100_000)
            }
        }
        if kill(-child, SIGTERM) == 0 {
            let stopBy = Date().addingTimeInterval(8)
            while kill(-child, 0) == 0 && Date() < stopBy { usleep(100_000) }
            if kill(-child, 0) == 0 {
                log("update: stopping what launcher \(version) left running")
                kill(-child, SIGKILL)
            }
        }
        lock.lock()
        trialSocket = -1
        let links = forwardedLinks
        forwardedLinks = []
        lock.unlock()
        close(mine)
        if !links.isEmpty {
            log("update: \(links.count) stella:// link(s) passed to launcher \(version) wait for Stella here")
            OpenLinks.requeue(links)
        }
        try? fm.removeItem(at: holdFile)
        if Self.bundleVersion(installed) == version {
            log("update: launcher \(version) took the installed launcher's place before it stopped; not refusing it")
        } else {
            refuse(version)
        }
        return false
    }

    private func refuse(_ version: Int) {
        lock.lock()
        defer { lock.unlock() }
        var record = TrialRecord.read(paths.root)
        record.candidate = 0
        record.attempts = 0
        record.refused = version
        record.write(paths.root)
        if Self.bundleVersion(candidateBundle) == version {
            try? FileManager.default.removeItem(at: candidateBundle)
        }
        if staged == version { staged = nil }
        log("update: launcher \(version) refused here; staying on \(Self.ownVersion) until a newer one is published")
    }

    private static func describe(_ status: Int32) -> String {
        let signal = status & 0x7f
        return signal == 0 ? "exited \((status >> 8) & 0xff)" : "was stopped by signal \(signal)"
    }

    /// stella:// links go to the installed launcher: Launch Services picks among every copy of
    /// this bundle id it knows, and this one is re-registered so its version is the one it sees.
    static func registerLinks(_ bundle: URL) {
        let status = LSRegisterURL(bundle as CFURL, true)
        if status != noErr { log("launcher: could not register \(bundle.path) for stella:// links (\(status))") }
    }

    func forwardLink(_ link: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard trialSocket >= 0 else { return false }
        forwardedLinks.append(link)
        let line = Array("link \(link)\n".utf8)
        _ = line.withUnsafeBytes { write(trialSocket, $0.baseAddress, $0.count) }
        return true
    }

    func forwardReopen() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard trialSocket >= 0 else { return false }
        let line = Array("reopen\n".utf8)
        _ = line.withUnsafeBytes { write(trialSocket, $0.baseAddress, $0.count) }
        return true
    }

    func confirmTrial() {
        guard LauncherTrial.pending else { return }
        log("update: Stella is ready; \(Self.ownVersion) becomes the installed launcher once the launcher that started it exits")
        LauncherTrial.ready { [self] in promoteTrial() }
    }

    /// One renamex_np(RENAME_SWAP) exchanges this bundle and the installed one, so the installed
    /// path always holds a whole launcher, and the one it replaced is kept in launcher-previous.
    private func promoteTrial() {
        let fm = FileManager.default
        let own = Bundle.main.bundleURL
        let version = Self.ownVersion
        var record = TrialRecord.read(paths.root)
        record.candidate = 0
        record.attempts = 0
        if own.standardizedFileURL.path != installed.standardizedFileURL.path, Self.bundleVersion(own) == version {
            let swapped = own.withUnsafeFileSystemRepresentation { from in
                installed.withUnsafeFileSystemRepresentation { to in
                    guard let from, let to else { return Int32(-1) }
                    return renamex_np(from, to, UInt32(RENAME_SWAP))
                }
            }
            if swapped == 0 {
                syncFolder(installed.deletingLastPathComponent())
                log("update: \(version) is the installed launcher now")
                Self.registerLinks(installed)
                if record.refused == version { record.refused = 0 }
                try? fm.removeItem(at: previousDir)
                let aside = previousDir.appendingPathComponent("Stella.app")
                if (try? fm.createDirectory(at: previousDir, withIntermediateDirectories: true)) != nil,
                   (try? fm.moveItem(at: own, to: aside)) != nil {
                    log("update: the launcher it replaced is in \(aside.path)")
                } else {
                    log("update: could not keep the launcher it replaced in \(previousDir.path); removing it")
                    try? fm.removeItem(at: own)
                }
            } else {
                log("update: could not swap \(version) into \(installed.path) (\(String(cString: strerror(errno)))); it runs this time and isn't tried again")
                record.refused = version
            }
        }
        record.write(paths.root)
        lock.lock()
        let deferred = deferredStart
        deferredStart = false
        lock.unlock()
        if deferred { start() }
    }

    /// What a handover gives the next launcher, which Launch Services starts with a fresh
    /// environment: the launcher's own settings, then what it hands Stella on purpose (the releases
    /// override, a data folder, a test root's harness and browser bridge). Nothing else named
    /// STELLA_* goes along: what a launcher sets for Stella is set again by the next one, and
    /// whatever started this launcher (Stella, an agent's shell) may have left its own behind.
    static let handoverEnvironment: Set<String> = [
        "STELLA_LAUNCHER_ROOT", "STELLA_LAUNCHER_KEY_FILE", "STELLA_LAUNCHER_BACKEND_URL",
        "STELLA_LAUNCHER_ENGINE", "STELLA_LAUNCHER_ENGINE_BIN", "STELLA_LAUNCHER_BUNDLE_MANIFEST",
        "STELLA_LAUNCHER_MIRROR_URL", "STELLA_LAUNCHER_UPDATE_URL", "STELLA_LAUNCHER_UPDATE_REQUIREMENT",
        "STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS", "STELLA_LAUNCHER_UPDATE_DELAY_SECONDS",
        "STELLA_LAUNCHER_READY_TIMEOUT_SECONDS", "STELLA_LAUNCHER_STABLE_SECONDS",
        "STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS", "STELLA_LAUNCHER_IDENTITY_RETRY_SECONDS",
        "STELLA_LAUNCHER_REPAIR_SECONDS", "STELLA_LAUNCHER_ELECTRON_IDENTITY_URL",
        "STELLA_LAUNCHER_UNSIGNED_ELECTRON",
        "STELLA_RELEASES_URL", "STELLA_DATA_DIR", "STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY",
        "STELLA_DEV_HARNESS_STORAGE_KEY_FILE", "STELLA_DEV_HARNESS_SESSION_TOKEN",
        "STELLA_V2_DEV_USER_DATA_DIR", "STELLA_BROWSER_BRIDGE",
        "STELLA_BROWSER_SOCKET_DIR", "STELLA_BROWSER_EXT_PORT",
    ]

    private static let toolEnv = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]

    private static func trim(_ text: String) -> String {
        String(text.trimmingCharacters(in: .whitespacesAndNewlines).suffix(400))
    }
}
