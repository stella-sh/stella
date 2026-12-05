import Foundation

/// Startup wire values mirror launcher/common/setup_report.h and the telemetry contract.
struct SetupStartup {
    static let key = ",\"startup\":{"
    let appRelease: String
    let engineVersion: String
    var termination = "other"
    private(set) var phase = "launching"
    var ready = false
    var head = ""

    init(appRelease: String?, engineVersion: String?) {
        self.appRelease = Self.revision(appRelease, lengths: [40, 64])
        self.engineVersion = engineVersion.map { Self.revision($0, lengths: [12]) } ?? "electron"
    }

    private static func revision(_ value: String?, lengths: [Int]) -> String {
        guard let value, lengths.contains(value.utf8.count), value.utf8.allSatisfy({
            (48...57).contains($0) || (97...102).contains($0)
        }) else { return "other" }
        return String(value.prefix(12))
    }

    mutating func spawned() { phase = "spawned" }

    /// launcher/common/setup_report.h RETURNED_FROM_NOTE: how the start the launcher went back from ended, beside
    /// refs/stella/returned-from in the checkout's git dir; the app adds it to its would_not_start update count.
    static let returnedFromNote = "stella-returned-from.json"

    static func note(_ startup: SetupStartup?, commit: String) -> String {
        let run = startup.flatMap { !$0.head.isEmpty && $0.head == commit ? $0 : nil }
        let phase = run.map { $0.ready ? "ready" : $0.phase } ?? "not-started"
        return "{\"commit\":\"\(commit)\",\"termination\":\"\(run?.termination ?? "none")\","
            + "\"phase\":\"\(phase)\",\"engine\":\"\(run?.engineVersion ?? "none")\"}\n"
    }

    mutating func advance(_ phase: String?) {
        if phase == "window-painted" { self.phase = "window-painted" }
        else if phase == "host-connected", self.phase == "spawned" { self.phase = "host-connected" }
    }

    static func exitBucket(code: Int32, signal: Int32) -> String {
        switch signal {
        case SIGABRT: return "signal-abort"
        case SIGSEGV: return "signal-segv"
        case SIGBUS: return "signal-bus"
        case SIGILL: return "signal-ill"
        case SIGKILL: return "signal-kill"
        case SIGTERM: return "signal-term"
        case SIGTRAP: return "signal-trap"
        case 0: break
        default: return "signal-other"
        }
        switch code {
        case 0: return "exit-0"
        case 1: return "exit-1"
        case 126: return "exit-126"
        case 127: return "exit-127"
        case ..<0: return "other"
        default: return "exit-other"
        }
    }

    static func json(_ startup: SetupStartup?) -> String {
        return key + "\"appRelease\":\"\(startup?.appRelease ?? "none")\","
            + "\"engineVersion\":\"\(startup?.engineVersion ?? "none")\","
            + "\"termination\":\"\(startup?.termination ?? "none")\","
            + "\"phase\":\"\(startup?.phase ?? "not-started")\"}"
    }
}

final class SetupReport {
    enum Stage: String, CaseIterable {
        case install, hydrate, start
    }

    private struct Run {
        var step: String
        var startedMs: Int64
        var eventId: String
        var gen: String
    }

    private let root: URL
    private let dataDir: URL
    private let isPublishedLauncher: Bool
    private var production: Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".stella-internal").path
        let isInternal = ProcessInfo.processInfo.environment["STELLA_COUNTS_INTERNAL"] == "1" || FileManager.default.fileExists(atPath: home)
        return isPublishedLauncher && !isInternal
    }
    private let selfHosted: () -> Bool
    private let lock = NSLock()
    private let sendLock = NSLock()
    private let queueLock = NSLock()
    private var senderFailures = 0
    private let senderWake = NSCondition()
    private var senderRunning = false, senderKicked = false
    private var runs: [Stage: Run] = [:]
    private(set) var installFailed = false

    init(paths: LauncherPaths, selfHosted: @escaping () -> Bool) {
        root = paths.root
        let env = ProcessInfo.processInfo.environment
        if paths.isolated {
            dataDir = paths.isolatedHome
        } else if let dir = env["STELLA_DATA_DIR"], !dir.isEmpty {
            dataDir = URL(fileURLWithPath: dir)
        } else {
            dataDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".stella")
        }
        isPublishedLauncher = Deployment.published && LauncherUpdater.ownVersion != 0 && !paths.isolated
        self.selfHosted = selfHosted
    }

    static let steps: Set<String> = [
        "bootstrap", "bundle", "bun", "engine", "git", "source", "sign", "packages", "start", "after_update", "ordinary",
    ]
    static func stepName(_ step: String?) -> String { step.flatMap { steps.contains($0) ? $0 : nil } ?? "other" }

    /// A class for a failure's message: SETUP_FAILURE_CAUSES, as setup_failure_cause in C.
    static func cause(_ message: String) -> String {
        let m = message.lowercased()
        func any(_ needles: [String]) -> Bool { needles.contains { m.contains($0) } }
        if m.contains("checksum") { return "checksum" }
        if any(["no space", "not enough space", "disk full", "disk is full", "enospc", "error 112)", "quota"]) { return "disk" }
        if any(["permission denied", "access is denied", "access denied", "operation not permitted", "eacces", "eperm",
                "error 5)", "error 32)", "being used by another process", "read-only file system"]) { return "access" }
        if any(["timed out", "timeout", "within ", "took too long"]) { return "timeout" }
        if any(["http", "could not resolve", "couldn't resolve", "could not connect", "couldn't connect", "connection",
                "network", "reach", "ssl", "tls", "certificate", "download", "offline", "internet", "curl",
                "winhttp", "error 120", "error 121"]) { return "network" }
        if any(["crash", "stopped before", "signal", "quit before"]) { return "crash" }
        if any(["git", "bun", "tar", "exit", "failed"]) { return "tool" }
        return "other"
    }

    private static func nowMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }
    private func stageFile(_ stage: Stage) -> URL { root.appendingPathComponent("setup-\(stage.rawValue).json") }
    private var queueFile: URL { root.appendingPathComponent("setup-counts.jsonl") }

    private enum CountsState {
        case on, off, unsure, hold
        var noted: Bool { self == .on || self == .hold }
    }

    /// Where optional telemetry needs a yes first (opt-in): the EU and EEA, the UK, South Korea, China and
    /// Québec, read from this Mac's time zone and locale as the app does
    /// (packages/node-shared/preferences/telemetry-opt-in-region.ts; keep the lists the same).
    private static let optInCountries: Set<String> = [
        "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT",
        "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO", "GB", "GG", "JE", "IM", "GI", "KR", "CN",
    ]
    private static let optInTimeZones: Set<String> = [
        "Europe/Amsterdam", "Europe/Athens", "Europe/Berlin", "Europe/Bratislava", "Europe/Brussels", "Europe/Bucharest",
        "Europe/Budapest", "Europe/Busingen", "Europe/Copenhagen", "Europe/Dublin", "Europe/Helsinki", "Europe/Lisbon",
        "Europe/Ljubljana", "Europe/Luxembourg", "Europe/Madrid", "Europe/Malta", "Europe/Mariehamn", "Europe/Nicosia",
        "Europe/Oslo", "Europe/Paris", "Europe/Prague", "Europe/Riga", "Europe/Rome", "Europe/Sofia", "Europe/Stockholm",
        "Europe/Tallinn", "Europe/Vaduz", "Europe/Vienna", "Europe/Vilnius", "Europe/Warsaw", "Europe/Zagreb",
        "Europe/London", "Europe/Belfast", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Jersey", "Europe/Gibraltar",
        "Asia/Nicosia", "Asia/Famagusta", "Atlantic/Azores", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Reykjavik",
        "Africa/Ceuta", "Arctic/Longyearbyen", "America/Cayenne", "America/Guadeloupe", "America/Martinique",
        "America/Marigot", "Indian/Reunion", "Indian/Mayotte",
        "Eire", "GB", "GB-Eire", "Iceland", "Poland", "Portugal", "CET", "EET", "MET", "WET",
        "Asia/Seoul", "ROK",
        "Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar", "PRC",
        "America/Montreal", "America/Toronto", "America/Blanc-Sablon", "America/Nipigon", "America/Thunder_Bay",
        "Canada/Eastern", "Atlantic/Jan_Mayen",
    ]

    private static var optInRegion: Bool {
        if optInTimeZones.contains(TimeZone.current.identifier) { return true }
        let locale = Locale.current
        let region = (locale.regionCode ?? "").uppercased()
        if optInCountries.contains(region) { return true }
        return locale.languageCode == "fr" && region == "CA"
    }

    private var countsState: CountsState {
        if selfHosted() { return .off }
        var marker = stat()
        if stat(dataDir.appendingPathComponent("telemetry/counts-off").path, &marker) == 0 { return .off }
        if errno != ENOENT && errno != ENOTDIR { return .unsure }
        if stat(dataDir.appendingPathComponent("telemetry/counts-allowed").path, &marker) != 0,
           errno != ENOENT && errno != ENOTDIR { return .unsure }
        let (state, granted) = preferencesCountsState
        return state == .on && !granted && Self.optInRegion ? .hold : state
    }

    private var preferencesCountsState: (CountsState, Bool) {
        var missing = false
        guard let data = Self.readBytes(dataDir.appendingPathComponent("preferences.json").path, missing: &missing) else {
            return (missing ? .on : .unsure, false)
        }
        guard let prefs = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return (.unsure, false) }
        let optIn = prefs["telemetryOptIn"] as? String
        if let optIn, optIn != "granted" { return (.off, false) }
        let granted = optIn == "granted"
        if let on = prefs["anonymousCountsEnabled"] as? Bool { return (on ? .on : .off, granted) }
        if let on = prefs["telemetryEnabled"] as? Bool { return (on ? .on : .off, granted) }
        return (.on, granted)
    }

    var enabled: Bool { countsState == .on }

    // ---- Counts generations (rules in launcher/common/setup_queue.h) ----

    private static let genTag = "\tgen=", genMax = 64, genUnknown = "?"

    private var countsGen: String? {
        let path = dataDir.appendingPathComponent("telemetry/anonymous-counts-consent").path
        let fd = open(path, O_RDONLY | O_CLOEXEC)
        if fd < 0 { return errno == ENOENT ? "" : nil }
        close(fd)
        var missing = false
        guard let data = Self.readBytes(path, missing: &missing),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let gen = json["gen"] as? String, !gen.isEmpty, gen.utf8.count <= Self.genMax,
              gen.utf8.allSatisfy({ $0 > 32 && $0 < 127 && $0 != 34 && $0 != 92 && $0 != 63 }) else { return nil }
        return gen
    }

    private func stageGen() -> String {
        guard countsState.noted else { return Self.genUnknown }
        for _ in 0..<4 {
            if let gen = countsGen { return gen }
            usleep(50_000)
        }
        return Self.genUnknown
    }

    private static func split(_ line: String) -> (body: String, gen: String) {
        guard let r = line.range(of: genTag) else { return (line, "") }
        return (String(line[..<r.lowerBound]), String(line[r.upperBound...]))
    }

    // ---- The install id and setup attempts (rules in launcher/common/setup_report.h) ----

    private enum IdRead {
        case found(String), missing, unknown, damaged
    }

    private static let settleMs: Int64 = 30_000
    private static let attemptsMax = 99

    static func isInstallId(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        guard bytes.count == 36 else { return false }
        let hex: (UInt8) -> Bool = { (48...57).contains($0) || (97...102).contains($0) }
        for (i, c) in bytes.enumerated() {
            switch i {
            case 8, 13, 18, 23: if c != 45 { return false }
            case 14: if c != 52 { return false }
            case 19: if !(c == 56 || c == 57 || c == 97 || c == 98) { return false }
            default: if !hex(c) { return false }
            }
        }
        return true
    }

    private static func readBytes(_ path: String, missing: inout Bool) -> Data? {
        missing = false
        let fd = open(path, O_RDONLY | O_CLOEXEC)
        if fd < 0 {
            missing = errno == ENOENT || errno == ENOTDIR
            return nil
        }
        defer { close(fd) }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = read(fd, &buffer, buffer.count)
            if n < 0 { return nil }
            if n == 0 { return data }
            data.append(buffer, count: n)
        }
    }

    private static func settled(_ path: String) -> IdRead {
        var info = stat()
        guard stat(path, &info) == 0 else { return .unknown }
        let writtenMs = Int64(info.st_mtimespec.tv_sec) * 1000 + Int64(info.st_mtimespec.tv_nsec) / 1_000_000
        return nowMs() - writtenMs >= settleMs ? .damaged : .unknown
    }

    private static func readInstallId(_ path: String) -> IdRead {
        var missing = false
        guard let data = readBytes(path, missing: &missing) else { return missing ? .missing : .unknown }
        let id = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return isInstallId(id) ? .found(id) : settled(path)
    }

    private static func readLegacyId(_ path: String) -> IdRead {
        var missing = false
        guard let data = readBytes(path, missing: &missing) else { return missing ? .missing : .unknown }
        guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return settled(path) }
        if let id = json["installId"] as? String, isInstallId(id) { return .found(id) }
        return .missing
    }

    private static func publish(_ path: String, _ body: String) -> Int {
        let tmp = "\(path).\(getpid()).\(UUID().uuidString.lowercased()).tmp"
        let bytes = Array(body.utf8)
        let fd = open(tmp, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return -1 }
        let written = bytes.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        let ok = written == bytes.count && fsync(fd) == 0
        close(fd)
        defer { unlink(tmp) }
        guard ok else { return -1 }
        // A hard link never replaces what is there.
        if link(tmp, path) == 0 { return 1 }
        if errno == EEXIST { return 0 }
        guard [EPERM, ENOTSUP, EXDEV, ENOSYS, EOPNOTSUPP].contains(errno) else { return -1 }
        // No hard links on this volume: create it exclusively instead.
        let direct = open(path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
        if direct < 0 { return errno == EEXIST ? 0 : -1 }
        let done = bytes.withUnsafeBytes { write(direct, $0.baseAddress, $0.count) } == bytes.count
        fsync(direct)
        close(direct)
        return done ? 1 : -1
    }

    private func installId() -> String? {
        let folder = dataDir.appendingPathComponent("telemetry").path
        let path = folder + "/install-id", legacyPath = folder + "/anonymous-counts.json"
        var out: String?
        let found = Self.readInstallId(path)
        switch found {
        case .found(let id): out = id
        case .unknown: break
        case .missing, .damaged:
            let legacy = Self.readLegacyId(legacyPath)
            if case .unknown = legacy { break }
            var clear = true
            if case .damaged = found {
                let again = Self.readInstallId(path)
                if case .found(let id) = again { out = id }
                if case .damaged = again {
                    clear = rename(path, "\(path).damaged-\(Self.nowMs())") == 0
                    if clear { log("counts: install id file held no id; moved aside") }
                } else {
                    clear = false
                }
            }
            guard clear else { break }
            try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true,
                                                     attributes: [.posixPermissions: 0o700])
            var adopted = false
            var id = UUID().uuidString.lowercased()
            if case .found(let older) = legacy {
                id = older
                adopted = true
            }
            let made = Self.publish(path, id + "\n")
            if made == 1 {
                out = id
                if case .damaged = found, !adopted { log("counts: install id replaced") }
                else { log("counts: install id \(adopted ? "carried over" : "made")") }
            } else if made == 0, case .found(let theirs) = Self.readInstallId(path) {
                out = theirs
            }
        }
        var missing = false
        if let out, Self.readBytes(legacyPath, missing: &missing) == nil, missing {
            _ = Self.publish(legacyPath, "{\"installId\":\"\(out)\",\"recorded\":{},\"lastActiveDay\":null,\"queue\":[]}")
        }
        return out
    }

    private func claimAttempt(id: String?) -> Int? {
        guard let id, Self.isInstallId(id) else { return nil }
        let folder = dataDir.appendingPathComponent("telemetry/setup-attempts/\(id)").path
        try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        for n in 1...Self.attemptsMax {
            let fd = open("\(folder)/\(n)", O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
            if fd >= 0 {
                close(fd)
                return n
            }
            if errno != EEXIST { return nil }
        }
        return Self.attemptsMax
    }

    private func save(_ stage: Stage, _ run: Run, pending: String? = nil) {
        var body = "{\"step\":\"\(run.step)\",\"startedAtMs\":\(run.startedMs),\"atMs\":\(Self.nowMs()),\"pid\":\(getpid()),"
            + "\"eventId\":\"\(run.eventId)\",\"gen\":\"\(run.gen)\""
        if let pending {
            let quoted = pending.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
            body += ",\"pending\":\"\(quoted)\""
        }
        Self.writeDurable(stageFile(stage).path, body + "}\n")
    }

    func begin(_ stage: Stage, step: String) {
        lock.lock()
        guard runs[stage] == nil else {
            lock.unlock()
            return
        }
        let run = Run(step: Self.stepName(step), startedMs: Self.nowMs(), eventId: UUID().uuidString.lowercased(),
                      gen: stageGen())
        runs[stage] = run
        if stage != .install {
            save(stage, run)
        } else {
            let state = countsState
            var attempt: Int?
            if state.noted { attempt = claimAttempt(id: installId()) }
            let line = !state.noted ? nil : countLine(UUID().uuidString.lowercased(), stage.rawValue, "started", step: nil,
                                                       cause: nil, ms: 0, attempt: attempt)
            withQueueLock {
                if let line {
                    save(stage, run, pending: line)
                    addLocked(line, gen: run.gen)
                }
                save(stage, run)
            }
        }
        lock.unlock()
        flushLater()
    }

    private static func isStarted(_ line: String) -> Bool {
        line.contains("\"outcome\":\"started\"") || line.contains("\"stage\":\"start\"")
    }

    func step(_ step: String) {
        lock.lock()
        defer { lock.unlock() }
        guard let stage: Stage = runs[.hydrate] != nil ? .hydrate : runs[.install] != nil ? .install : nil,
              var run = runs[stage], run.step != Self.stepName(step) else { return }
        run.step = Self.stepName(step)
        runs[stage] = run
        save(stage, run)
    }

    func active(_ stage: Stage) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return runs[stage] != nil
    }

    func end(_ stage: Stage, _ outcome: String?, failure: String? = nil, startup: SetupStartup? = nil) {
        lock.lock()
        guard let run = runs.removeValue(forKey: stage) else {
            lock.unlock()
            return
        }
        if stage == .install && outcome == "failed" { installFailed = true }
        let line = !countsState.noted ? nil : outcome.map { outcome in countLine(run.eventId, stage.rawValue, outcome,
                                                         step: outcome == "done" && stage != .start ? nil : run.step,
                                                         cause: outcome == "failed" ? Self.cause(failure ?? "") : nil,
                                                         ms: Self.nowMs() - run.startedMs, startup: startup) }
        withQueueLock {
            if let line { addLocked(line, gen: run.gen) }
            Self.writeDurable(stageFile(stage).path, "")
        }
        lock.unlock()
        flushLater()
    }

    func touch(_ stage: Stage) {
        lock.lock()
        defer { lock.unlock() }
        if let run = runs[stage] { save(stage, run) }
    }

    // ---- A start that doesn't reach the window (launcher/common/setup_report.h has the rules) ----

    static let startTouchSeconds: TimeInterval = 5
    static func startVersion(commit: String, engine: String?) -> String {
        "\(commit.prefix(80)) \((engine ?? "electron").prefix(40))"
    }

    private func startKind(_ version: String, _ readyFile: URL) -> String? {
        guard let text = try? String(contentsOf: readyFile, encoding: .utf8) else { return nil }
        let ready = text.trimmingCharacters(in: .newlines)
        if ready.isEmpty { return nil }
        return ready == version ? "ordinary" : "after_update"
    }

    func beginStart(version: String, readyFile: URL) {
        guard countsState.noted else { return }
        begin(.start, step: startKind(version, readyFile) ?? "other")
    }

    func startReady(version: String, readyFile: URL) {
        lock.lock()
        let afterUpdate = runs[.start]?.step == "after_update"
        lock.unlock()
        if startKind(version, readyFile) != "ordinary" {
            do { try (version + "\n").write(to: readyFile, atomically: true, encoding: .utf8) } catch {
                log("counts: could not save which version reached ready")
            }
        }
        end(.start, afterUpdate ? "done" : nil)
    }

    func noteAbandoned() {
        let state = countsState
        withQueueLock {
            for stage in Stage.allCases {
                let file = stageFile(stage)
                guard let data = try? Data(contentsOf: file) else { continue }
                if state.noted, let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    let started = (json["startedAtMs"] as? NSNumber)?.int64Value ?? 0
                    let at = (json["atMs"] as? NSNumber)?.int64Value ?? started
                    var gen = ""
                    if let named = json["gen"] {
                        if let named = named as? String, named.utf8.count <= Self.genMax,
                           !named.contains(where: { $0 == "\t" || $0 == "\n" || $0 == "\r" }) {
                            gen = named
                        } else {
                            gen = Self.genUnknown
                        }
                    }
                    if let now = countsGen, now != gen {
                        log("counts: setup \(stage.rawValue) started before anonymous counts were last turned off; not counted")
                    } else {
                        if let pending = json["pending"] as? String { addLocked(pending, gen: gen) }
                        let named = (json["eventId"] as? String).flatMap { Self.isInstallId($0) ? $0 : nil }
                        let id = named ?? UUID().uuidString.lowercased()
                        let queued = try? String(contentsOf: queueFile, encoding: .utf8)
                        if Self.lines(queued).contains(where: { Self.lineId($0) == id }) {
                            log("counts: setup \(stage.rawValue) had ended before the launcher stopped; its count waits")
                        } else {
                            addLocked(countLine(id, stage.rawValue, "abandoned", step: Self.stepName(json["step"] as? String),
                                                cause: nil, ms: at - started), gen: gen)
                        }
                    }
                }
                Self.writeDurable(file.path, "")
            }
        }
        flushLater()
    }

    // ---- The queue (rules in launcher/common/setup_queue.h) ----

    private static let maxEvents = 20 // ANONYMOUS_COUNTS_MAX_EVENTS
    private static let maxBody = 8192 // ANONYMOUS_COUNTS_MAX_BODY_BYTES
    private static let envelope = 320
    private static let maxAgeMs: Int64 = 30 * 24 * 60 * 60 * 1000
    private static let maxBytes = 2 * 1024 * 1024
    private static let retryMinMs: Int64 = 5000, retryMaxMs: Int64 = 15 * 60 * 1000, retryAfterMaxMs: Int64 = 60 * 60 * 1000

    private func withQueueLock<T>(_ body: () -> T) -> T {
        queueLock.lock()
        defer { queueLock.unlock() }
        let fd = open(root.appendingPathComponent("setup-counts.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        if fd >= 0 { while flock(fd, LOCK_EX) != 0 && errno == EINTR {} }
        defer { if fd >= 0 { close(fd) } }
        return body()
    }

    @discardableResult
    private static func writeDurable(_ path: String, _ text: String) -> Bool {
        let dir = (path as NSString).deletingLastPathComponent
        defer {
            let d = open(dir, O_RDONLY | O_CLOEXEC)
            if d >= 0 {
                fsync(d)
                close(d)
            }
        }
        if text.isEmpty { return unlink(path) == 0 || errno == ENOENT }
        let tmp = "\(path).tmp-\(getpid())-\(UUID().uuidString.lowercased())"
        let bytes = Array(text.utf8)
        let fd = open(tmp, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }
        var off = 0, ok = true
        while off < bytes.count {
            let w = bytes[off...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
            if w <= 0 {
                ok = false
                break
            }
            off += w
        }
        ok = ok && (fcntl(fd, F_FULLFSYNC) == 0 || fsync(fd) == 0)
        close(fd)
        if ok && rename(tmp, path) == 0 { return true }
        unlink(tmp)
        return false
    }

    private static func lines(_ text: String?) -> [String] {
        (text ?? "").split(whereSeparator: { $0 == "\n" || $0 == "\r\n" || $0 == "\r" })
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    private static func joined(_ lines: [String]) -> String { lines.isEmpty ? "" : lines.joined(separator: "\n") + "\n" }

    private static func lineId(_ line: String) -> String? {
        guard let r = line.range(of: "\"eventId\":\"") else { return nil }
        let rest = line[r.upperBound...]
        let id = String(rest.prefix(36))
        guard rest.dropFirst(36).first == "\"", isInstallId(id) else { return nil }
        return id
    }

    private static func lineTime(_ line: String) -> Int64 {
        guard let r = line.range(of: "\"occurredAtMs\":") else { return 0 }
        return Int64(line[r.upperBound...].prefix { $0.isASCII && $0.isNumber }) ?? 0
    }

    private static func compact(_ text: String?, adding add: String?, addGen: String = "", now: Int64,
                                gen: String?) -> (lines: [String], dropped: Int, stale: Int) {
        var out: [String] = [], seen = Set<String>(), dropped = 0, stale = 0
        for line in lines(text) {
            let at = lineTime(line)
            guard let id = lineId(line), !(at > 0 && at < now - maxAgeMs), seen.insert(id).inserted else {
                dropped += 1
                continue
            }
            if let gen, split(line).gen != gen {
                stale += 1
                continue
            }
            out.append(line)
        }
        if let add = add?.trimmingCharacters(in: .whitespacesAndNewlines), let id = lineId(add), !seen.contains(id) {
            if let gen, addGen != gen {
                stale += 1
            } else {
                out.append(addGen.isEmpty ? add : add + genTag + addGen)
            }
        }
        var total = out.reduce(0) { $0 + $1.utf8.count + 1 }
        while total > maxBytes, !out.isEmpty {
            total -= out.removeFirst().utf8.count + 1
            dropped += 1
        }
        return (out, dropped + stale, stale)
    }

    private func logDropped(_ dropped: Int, stale: Int) {
        if stale > 0 { log("counts: left out \(stale) setup event(s) counted before anonymous counts were last turned off") }
        if dropped > stale {
            log("counts: left out \(dropped - stale) queued setup event(s) the worker would not take (too old, unreadable, or past the queue's size)")
        }
    }

    private func addLocked(_ line: String, gen: String) {
        let text = try? String(contentsOf: queueFile, encoding: .utf8)
        let (kept, dropped, stale) = Self.compact(text, adding: line, addGen: gen, now: Self.nowMs(), gen: countsGen)
        let next = Self.joined(kept)
        if next != (text ?? ""), !Self.writeDurable(queueFile.path, next) { log("counts: could not save a setup event") }
        logDropped(dropped, stale: stale)
    }

    private func countLine(_ eventId: String, _ stage: String, _ outcome: String, step: String?, cause: String?, ms: Int64,
                           startup: SetupStartup? = nil, attempt: Int? = nil) -> String {
        let seconds = min(max((ms + 500) / 1000, 0), 7 * 24 * 3600)
        let step = stage == Stage.start.rawValue && step == "other" ? nil : step
        var event = "{\"type\":\"setup_outcome\",\"stage\":\"\(stage)\",\"outcome\":\"\(outcome)\""
        if let step { event += ",\"step\":\"\(step)\"" }
        if let cause { event += ",\"cause\":\"\(cause)\"" }
        event += ",\"seconds\":\(seconds)"
        if let attempt { event += ",\"attempt\":\(attempt)" }
        if stage == "install", outcome == "failed" { event += SetupStartup.json(startup) }
        if stage == Stage.start.rawValue, outcome != "done", let startup { event += SetupStartup.json(startup) }
        event += "}"
        log("counts: setup \(stage) \(outcome)\(step.map { " at \($0)" } ?? "")\(cause.map { " \($0)" } ?? "") after \(seconds)s\(attempt.map { " (attempt \($0))" } ?? "")")
        return "{\"eventId\":\"\(eventId)\",\"occurredAtMs\":\(Self.nowMs()),\"event\":\(event)}"
    }

    private func pick(_ lines: [String], gen: String) -> (lines: [String], ids: [String]) {
        var out: [String] = [], ids: [String] = [], size = 0, started: Bool?
        for tagged in lines where out.count < Self.maxEvents {
            let (line, lineGen) = Self.split(tagged)
            guard lineGen == gen, let id = Self.lineId(line) else { continue }
            let isStarted = Self.isStarted(line)
            if let started, started != isStarted { continue }
            let n = line.utf8.count + (out.isEmpty ? 0 : 1)
            if size + n > Self.maxBody - Self.envelope {
                if out.isEmpty { continue }
                break
            }
            out.append(line)
            ids.append(id)
            size += n
            started = isStarted
        }
        return (out, ids)
    }

    private enum Verdict { case answered, untaken }

    private static func answer(_ status: Int, _ body: Data?, ids: [String]) -> (Verdict, removed: [String], deferred: Int) {
        let json = body.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
        if (200..<300).contains(status) {
            guard json?["stored"] is [Any] else { return (.answered, ids, 0) }
            func listed(_ key: String) -> Set<String> {
                Set(((json?[key] as? [Any]) ?? []).compactMap { ($0 as? String) ?? (($0 as? [String: Any])?["eventId"] as? String) })
            }
            let gone = listed("stored").union(listed("rejected")), later = listed("deferred")
            return (.answered, ids.filter { gone.contains($0) }, ids.filter { !gone.contains($0) && later.contains($0) }.count)
        }
        return (.untaken, [], 0)
    }

    private static func jitter(_ d: Int64) -> Int64 {
        let spread = d / 4
        return spread > 0 ? d - spread + Int64.random(in: 0...(2 * spread)) : d
    }

    private func backoff(_ retryAfterMs: Int64) -> Int64 {
        senderFailures += 1
        var d = Self.retryMinMs
        for _ in 1..<max(senderFailures, 1) where d < Self.retryMaxMs { d *= 2 }
        d = Self.jitter(min(d, Self.retryMaxMs))
        return max(min(retryAfterMs, Self.retryAfterMaxMs), d)
    }

    private func round() -> Int64? {
        sendLock.lock()
        defer { sendLock.unlock() }
        let now = Self.nowMs(), state = countsState
        var batch: [String] = [], ids: [String] = [], waits = false, gen: String?
        withQueueLock {
            let text = try? String(contentsOf: queueFile, encoding: .utf8)
            if state == .off {
                if text != nil {
                    Self.writeDurable(queueFile.path, "")
                    log("counts: anonymous counts are off; removed the waiting setup events")
                }
                return
            }
            gen = countsGen
            let (kept, dropped, stale) = Self.compact(text, adding: nil, now: now, gen: gen)
            if dropped > 0 {
                Self.writeDurable(queueFile.path, Self.joined(kept))
                logDropped(dropped, stale: stale)
            }
            waits = !kept.isEmpty
            if waits && state == .on, let gen { (batch, ids) = pick(kept, gen: gen) }
        }
        guard waits else { return nil }
        guard state == .on, let gen else {
            log("counts: can't read whether anonymous counts are on\(gen == nil ? " (or since when)" : ""); setup events wait")
            return backoff(0)
        }
        guard !batch.isEmpty else { return nil }
        guard let id = installId(), countsState == .on, countsGen == gen else { return backoff(0) }
        let production = self.production
        let prefix = "{\"schemaVersion\":1,\"environment\":\"\(production ? "production" : "development")\","
            + "\"installId\":\"\(id)\",\"release\":\"0.0.0+l\(LauncherUpdater.ownVersion)\",\"platform\":\"darwin\","
        let configured = ProcessInfo.processInfo.environment["STELLA_ANONYMOUS_COUNTS_ENDPOINT"]?
            .trimmingCharacters(in: .whitespaces)
        let endpoint = configured.flatMap { $0.isEmpty ? nil : $0 } ?? (production
            ? "https://stella-v2-telemetry.fromyou.workers.dev/v1/counts"
            : "https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts")
        guard let url = URL(string: endpoint) else { return nil }
        func post(_ lines: [String]) -> (status: Int, body: Data?, retryAfterMs: Int64) {
            var request = URLRequest(url: url, timeoutInterval: 10)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data((prefix + "\"events\":[\(lines.joined(separator: ","))]}").utf8)
            var status = 0, answer: Data?, retryAfter: Int64 = 0
            let done = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: request) { data, response, _ in
                if let http = response as? HTTPURLResponse {
                    status = http.statusCode
                    answer = data
                    if let value = http.value(forHTTPHeaderField: "Retry-After"), let seconds = Int64(value.trimmingCharacters(in: .whitespaces)) {
                        retryAfter = seconds * 1000
                    }
                }
                done.signal()
            }.resume()
            guard done.wait(timeout: .now() + 12) == .success else { return (0, nil, 0) }
            return (status, answer, retryAfter)
        }
        let result = post(batch)
        let (verdict, removed, deferred) = Self.answer(result.status, result.body, ids: ids)
        if !removed.isEmpty {
            let gone = Set(removed)
            withQueueLock {
                let text = try? String(contentsOf: queueFile, encoding: .utf8)
                Self.writeDurable(queueFile.path, Self.joined(Self.lines(text).filter { Self.lineId($0).map { !gone.contains($0) } ?? true }))
            }
        }
        var next: Int64
        if verdict == .answered, !removed.isEmpty {
            senderFailures = 0
            next = removed.count < ids.count ? backoff(result.retryAfterMs) : 0
        } else {
            next = backoff(result.retryAfterMs)
        }
        log("counts: \(ids.count) setup event(s) to \(endpoint): HTTP \(result.status); "
            + "\(removed.count) done\(deferred > 0 ? ", some deferred" : ""), next try \(next == 0 ? "now" : "in \((next + 500) / 1000)s")")
        return next
    }

    func flush() {
        for _ in 0..<8 {
            if round() != 0 { return }
        }
    }

    func flushLater() {
        senderWake.lock()
        senderKicked = true
        senderWake.signal()
        let start = !senderRunning
        senderRunning = true
        senderWake.unlock()
        guard start else { return }
        Thread.detachNewThread { [self] in
            while true {
                let next = round()
                senderWake.lock()
                if next != 0 {
                    let deadline = next.map { Date(timeIntervalSinceNow: Double($0) / 1000) }
                    while !senderKicked {
                        if let deadline {
                            if !senderWake.wait(until: deadline) { break }
                        } else {
                            senderWake.wait()
                        }
                    }
                }
                senderKicked = false
                senderWake.unlock()
            }
        }
    }
}
