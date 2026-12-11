import Darwin
import Foundation

final class EventQueue<T> {
    private var items: [T] = []
    private let condition = NSCondition()

    func post(_ item: T) {
        condition.lock()
        items.append(item)
        condition.signal()
        condition.unlock()
    }

    func next(until deadline: Date?) -> T? {
        condition.lock()
        defer { condition.unlock() }
        while items.isEmpty {
            if let deadline {
                if !condition.wait(until: deadline) && items.isEmpty { return nil }
            } else {
                condition.wait()
            }
        }
        return items.removeFirst()
    }
}

final class OutputCapture {
    private let lock = NSLock()
    private var lines: [String] = []
    private var partial = ""
    private let limit: Int
    private let logFile: URL
    private let file: FileHandle?
    private var unchecked = 0

    init(logFile: URL, limit: Int = 40) {
        self.limit = limit
        self.logFile = logFile
        trimLog(logFile)
        let fd = open(logFile.path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o644)
        file = fd >= 0 ? FileHandle(fileDescriptor: fd, closeOnDealloc: true) : nil
    }

    func append(_ data: Data) {
        try? file?.write(contentsOf: data)
        lock.lock()
        defer { lock.unlock() }
        unchecked += data.count
        if unchecked >= logCheckEvery {
            unchecked = 0
            trimLog(logFile)
        }
        partial += String(decoding: data, as: UTF8.self)
        var parts = partial.components(separatedBy: "\n")
        partial = parts.removeLast()
        lines.append(contentsOf: parts)
        if lines.count > limit { lines.removeFirst(lines.count - limit) }
    }

    var lastLines: [String] {
        lock.lock()
        defer { lock.unlock() }
        let all = partial.isEmpty ? lines : lines + [partial]
        return Array(all.suffix(limit))
    }

    func close() { try? file?.close() }
}

final class OutputPipe {
    private let lock = NSLock()
    private let fd: Int32
    private let output: OutputCapture
    private var open = true

    init(fd: Int32, output: OutputCapture) {
        self.fd = fd
        self.output = output
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    }

    func readUntilEOF() {
        var poller = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        while true {
            if poll(&poller, 1, -1) < 0 && errno != EINTR { return }
            if !readAvailable() { return }
        }
    }

    func readAvailable() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard open else { return false }
        var buffer = [UInt8](repeating: 0, count: 16384)
        while true {
            let count = read(fd, &buffer, buffer.count)
            if count > 0 {
                output.append(Data(buffer[0..<count]))
                continue
            }
            if count < 0 && errno == EINTR { continue }
            if count < 0 && errno == EAGAIN { return true }
            open = false
            close(fd)
            return false
        }
    }
}

/// Spawned with responsibility disclaimed so Stella.app, not the launcher,
/// owns its TCC prompts.
final class ElectronProcess {
    enum Event {
        case message([String: Any])
        case exited(code: Int32, signal: Int32)
        case timer(String)
    }

    /// Where the host can connect again after losing its fd-3 channel, and the file it writes its startup state to
    /// (main/launcher-client.ts). `loseChannel` (test roots only) closes this end of fd 3 and never serves the socket.
    struct Liveness {
        var socketPath: String?
        var statusFile: URL?
        var loseChannel = false
    }

    let pid: pid_t
    let events = EventQueue<Event>()
    let output: OutputCapture
    private var channelFd: Int32
    private var channelDone: DispatchSemaphore
    private let writeLock = NSLock()
    private let reapLock = NSLock()
    private var reaped = false
    private let outputPipe: OutputPipe
    private let isEngine: Bool
    private var listenFd: Int32 = -1
    private var listening = false
    private let liveness: Liveness
    private(set) var accepted = 0
    private(set) var refused = 0
    private var lastRefused = ""
    /// Set by the supervisor once Stella said it is exiting: its channel closing then is expected.
    var exitAnnounced = false
    private let hostsLock = NSLock()
    /// The engine's start time, telling its session from one a later process that reuses its pid leads.
    private var engineStart: UInt64 = 0
    /// This launcher ended it (terminate): what its session leaves behind is ended too. Guarded by hostsLock.
    private var ended = false
    /// When it was reaped (guarded by reapLock): a crash's time after ready, not counting the cleanup after it.
    private var reapedAt: Date?

    init(executable: URL, args: [String], cwd: URL, env baseEnv: [String: String], logFile: URL, isEngine: Bool = false,
         liveness: Liveness = Liveness()) throws {
        output = OutputCapture(logFile: logFile)
        output.append(Data("\n===== launch \(Date()) =====\n".utf8))
        self.isEngine = isEngine
        self.liveness = liveness
        var env = baseEnv
        var listener: Int32 = -1
        if let file = liveness.statusFile {
            unlink(file.path)
            env["STELLA_LAUNCHER_STATUS_FILE"] = file.path
        }
        if let path = liveness.socketPath {
            if !liveness.loseChannel {
                listener = ElectronProcess.listen(at: path)
                if listener < 0 {
                    log("supervisor: no reconnect socket for Stella's channel (\(path)): \(String(cString: strerror(errno)))")
                }
            }
            if listener >= 0 || liveness.loseChannel { env["STELLA_LAUNCHER_SOCKET"] = path }
        }

        var pair: [Int32] = [0, 0]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else {
            throw LauncherError("socketpair failed: \(String(cString: strerror(errno)))")
        }
        var pipeFds: [Int32] = [0, 0]
        guard pipe(&pipeFds) == 0 else { throw LauncherError("pipe failed") }
        // Keep the child's end above 3 so dup2 onto 3 is never a no-op.
        let childChannel = fcntl(pair[1], F_DUPFD_CLOEXEC, 10)
        close(pair[1])
        channelFd = pair[0]
        _ = fcntl(channelFd, F_SETFD, FD_CLOEXEC)
        _ = fcntl(pipeFds[0], F_SETFD, FD_CLOEXEC)
        var nosig: Int32 = 1
        setsockopt(channelFd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_adddup2(&actions, pipeFds[1], 1)
        posix_spawn_file_actions_adddup2(&actions, pipeFds[1], 2)
        posix_spawn_file_actions_adddup2(&actions, childChannel, 3)
        posix_spawn_file_actions_addchdir_np(&actions, cwd.path)

        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        var noSignals = sigset_t()
        sigemptyset(&noSignals)
        posix_spawnattr_setsigmask(&attr, &noSignals)
        var allSignals = sigset_t()
        sigfillset(&allSignals)
        posix_spawnattr_setsigdefault(&attr, &allSignals)
        // The engine leads its own session (POSIX_SPAWN_SETSID, 0x0400): what it and its hosts start that doesn't detach
        // stays in it, so what outlives the engine is found by session id (endLeftInSession).
        let ownSession: Int32 = isEngine ? 0x0400 : 0
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | ownSession))
        ElectronProcess.disclaimResponsibility(&attr)

        let argv = ([executable.path] + args).map { strdup($0) } + [nil]
        let envp = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer {
            argv.forEach { free($0) }
            envp.forEach { free($0) }
        }
        var child: pid_t = 0
        let status = posix_spawn(&child, executable.path, &actions, &attr, argv, envp)
        close(pipeFds[1])
        close(childChannel)
        guard status == 0 else {
            close(pipeFds[0])
            close(pair[0])
            if listener >= 0 {
                close(listener)
                if let path = liveness.socketPath { unlink(path) }
            }
            throw LauncherError("posix_spawn \(executable.path): \(String(cString: strerror(status)))")
        }
        pid = child
        if isEngine, let info = ElectronProcess.bsdInfo(child) {
            engineStart = ElectronProcess.startTime(info)
            ElectronProcess.remember(child, engineStart)
        }
        log("supervisor: spawned \(isEngine ? "stella-engine" : "Electron") pid \(child)")

        let outputPipe = OutputPipe(fd: pipeFds[0], output: output)
        self.outputPipe = outputPipe
        Thread.detachNewThread { outputPipe.readUntilEOF() }

        let events = self.events
        channelDone = DispatchSemaphore(value: 0)
        listenFd = listener
        if liveness.loseChannel {
            log("supervisor: test: Stella's channel is closed from this end and its reconnect socket is never served")
            close(channelFd)
            channelFd = -1
            channelDone.signal()
        } else {
            readChannel(channelFd, done: channelDone)
        }
        if listenFd >= 0 {
            listening = true
            let listenFd = self.listenFd
            Thread.detachNewThread { [weak self] in
                var poller = pollfd(fd: listenFd, events: Int16(POLLIN), revents: 0)
                while let self, self.stillListening() {
                    if poll(&poller, 1, 250) > 0 { self.acceptChannel() }
                }
            }
        }

        Thread.detachNewThread { [weak self] in
            var status: Int32 = 0
            while waitpid(child, &status, 0) == -1 && errno == EINTR {}
            self?.markReaped()
            if let done = self?.currentChannelDone() { _ = done.wait(timeout: .now() + 1) }
            let exitCode = (status & 0x7f) == 0 ? (status >> 8) & 0xff : -1
            let signal = (status & 0x7f) != 0 ? status & 0x7f : 0
            self?.endLeftInSession(signaled: signal != 0)
            events.post(.exited(code: exitCode, signal: signal))
        }
    }

    private static func listen(at path: String) -> Int32 {
        var addr = sockaddr_un()
        let capacity = MemoryLayout.size(ofValue: addr.sun_path)
        guard path.utf8.count < capacity else {
            errno = ENAMETOOLONG
            return -1
        }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return -1 }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.copyBytes(from: Array(path.utf8) + [0])
        }
        unlink(path)
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, Darwin.listen(fd, 4) == 0 else {
            let error = errno
            close(fd)
            unlink(path)
            errno = error
            return -1
        }
        return fd
    }

    private func stillListening() -> Bool {
        writeLock.lock()
        defer { writeLock.unlock() }
        return listening
    }

    private func currentChannelDone() -> DispatchSemaphore {
        writeLock.lock()
        defer { writeLock.unlock() }
        return channelDone
    }

    /// Reads one connection's lines until it ends; the reader closes its own descriptor.
    private func readChannel(_ fd: Int32, done: DispatchSemaphore) {
        let events = self.events
        Thread.detachNewThread { [weak self] in
            defer { done.signal() }
            var buffer = [UInt8](repeating: 0, count: 8192)
            var pending = Data()
            while true {
                let count = read(fd, &buffer, buffer.count)
                if count < 0 && errno == EINTR { continue }
                if count <= 0 { break }
                pending.append(contentsOf: buffer[0..<count])
                while let newline = pending.firstIndex(of: 0x0A) {
                    let line = pending[pending.startIndex..<newline]
                    pending.removeSubrange(pending.startIndex...newline)
                    if let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                        events.post(.message(object))
                    } else {
                        log("channel: ignored malformed line \(String(decoding: line, as: UTF8.self).prefix(200))")
                    }
                }
            }
            self?.channelEnded(fd)
        }
    }

    private func channelEnded(_ fd: Int32) {
        writeLock.lock()
        let wasCurrent = channelFd == fd
        if wasCurrent { channelFd = -1 }
        let listens = listening && !exitAnnounced
        writeLock.unlock()
        close(fd)
        if wasCurrent && listens && !isReaped() {
            log("channel: Stella's host closed its channel; listening for it again")
        }
    }

    /// Takes Stella's host back on the reconnect socket; anything that isn't the engine or one of its descendants is let go.
    private func acceptChannel() {
        let fd = accept(listenFd, nil, nil)
        guard fd >= 0 else { return }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var nosig: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
        var uid: uid_t = 0
        var gid: gid_t = 0
        var peer: pid_t = 0
        var size = socklen_t(MemoryLayout<pid_t>.size)
        let known = getpeereid(fd, &uid, &gid) == 0 && getsockopt(fd, 0 /* SOL_LOCAL */, 0x002 /* LOCAL_PEERPID */, &peer, &size) == 0
        guard known, uid == geteuid(), ElectronProcess.descends(peer, from: pid) else {
            writeLock.lock()
            refused += 1
            lastRefused = "pid \(peer) uid \(uid)"
            writeLock.unlock()
            log("channel: refused a client \(isEngine ? "stella-engine" : "Electron") didn't start (pid \(peer) uid \(uid))")
            close(fd)
            return
        }
        let done = DispatchSemaphore(value: 0)
        writeLock.lock()
        let old = channelFd
        channelFd = fd
        channelDone = done
        accepted += 1
        let connection = accepted + 1
        writeLock.unlock()
        if old >= 0 { shutdown(old, SHUT_RDWR) }
        log("channel: Stella's host connected again (pid \(peer), connection \(connection))")
        readChannel(fd, done: done)
    }

    private static func bsdInfo(_ pid: pid_t) -> proc_bsdinfo? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return info
    }

    private static func startTime(_ info: proc_bsdinfo) -> UInt64 {
        UInt64(info.pbi_start_tvsec) * 1_000_000 + UInt64(info.pbi_start_tvusec)
    }

    static func descends(_ candidate: pid_t, from ancestor: pid_t) -> Bool {
        var pid = candidate
        for _ in 0..<32 {
            if pid == ancestor { return true }
            guard pid > 1, let info = bsdInfo(pid) else { return false }
            pid = pid_t(info.pbi_ppid)
        }
        return false
    }

    private static func listPids(_ type: UInt32, _ typeInfo: UInt32) -> [pid_t] {
        var pids = [pid_t](repeating: 0, count: 4096)
        let bytes = pids.withUnsafeMutableBytes { proc_listpids(type, typeInfo, $0.baseAddress, Int32($0.count)) }
        guard bytes > 0 else { return [] }
        return Array(pids.prefix(Int(bytes) / MemoryLayout<pid_t>.size)).filter { $0 > 0 }
    }

    /// git and its helpers (git-remote-http, git-upload-pack, ...): killed mid-write they leave 0-byte lock files in
    /// .git that wedge every later sync, so they are only ever asked to end (git removes its lock files on SIGTERM).
    private static func isGit(_ name: String) -> Bool { name.hasPrefix("git") }

    /// Stella's own executables: those under its install (runtimes/, app/, bin/, servers/: the engine, Bun, the
    /// runtime, CLIs Stella ships), and the engine and Bun a start was handed (set by the launcher before it starts an
    /// engine). Only those (and git) are ever signalled by the session sweep: anything else in an engine's session (an
    /// app Stella opened for the person, what a person's agent started) is theirs and is left running.
    private static var ownRoots: [String] = []
    private static var ownExecutables: [String] = []

    static func ownPrograms(roots: [URL], executables: [URL]) {
        sessionsLock.lock()
        defer { sessionsLock.unlock() }
        let resolve = { (url: URL) in url.resolvingSymlinksInPath().standardizedFileURL.path }
        ownRoots = roots.map(resolve).filter { $0.count > 1 }
        ownExecutables = executables.map(resolve)
    }

    private static func isOwnProgram(_ pid: pid_t) -> Bool {
        var buffer = [CChar](repeating: 0, count: 4096) // PROC_PIDPATHINFO_MAXSIZE
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return false }
        let path = String(cString: buffer)
        return ownExecutables.contains(path) || ownRoots.contains { path.hasPrefix($0 + "/") }
    }

    /// The sessions of the engines this launcher started (and, on trial, of the launcher that started it,
    /// STELLA_LAUNCHER_EARLIER_SESSIONS): a runtime one start leaves for the next to reuse (the runtime-aot worker
    /// after a relaunch) stays in the earlier engine's session, so a sweep covers every one that still has members.
    private static let sessionsLock = NSLock()
    private static var sessions: [(sid: pid_t, start: UInt64)] = []
    static let earlierSessionsVariable = "STELLA_LAUNCHER_EARLIER_SESSIONS"

    private static func remember(_ sid: pid_t, _ start: UInt64) {
        guard sid > 1, start != 0 else { return }
        sessionsLock.lock()
        defer { sessionsLock.unlock() }
        guard !sessions.contains(where: { $0.sid == sid && $0.start == start }) else { return }
        if sessions.count >= 8 { sessions.removeFirst() }
        sessions.append((sid, start))
    }

    /// "sid:start,..." for a launcher this one starts on trial.
    static func sessionsValue() -> String {
        sessionsLock.lock()
        defer { sessionsLock.unlock() }
        return sessions.map { "\($0.sid):\($0.start)" }.joined(separator: ",")
    }

    static func adoptEarlierSessions() {
        let value = ProcessInfo.processInfo.environment[earlierSessionsVariable] ?? ""
        unsetenv(earlierSessionsVariable)
        for item in value.split(separator: ",") {
            let parts = item.split(separator: ":")
            if parts.count == 2, let sid = pid_t(parts[0]), let start = UInt64(parts[1]) { remember(sid, start) }
        }
    }

    /// What is left of those sessions, signalled with `sig` (0: only counted): git members only when `git` is set,
    /// the others only when `others` is set; only git and Stella's own programs (isOwnProgram) count, the rest is never
    /// touched. A session whose leader still leads it (a live engine) is skipped.
    /// Returns how many non-git and git members there are; sessions with nothing left are forgotten when `prune`.
    @discardableResult
    private static func signalSessions(_ sig: Int32, git: Bool, others: Bool, prune: Bool = false) -> (others: Int, git: Int) {
        sessionsLock.lock()
        defer { sessionsLock.unlock() }
        var count = (others: 0, git: 0)
        let live = sessions.map { getsid($0.sid) == $0.sid }
        var members = [Int](repeating: 0, count: sessions.count)
        for member in listPids(UInt32(PROC_ALL_PIDS), 0) {
            let sid = getsid(member)
            guard sid > 1, sid != member, let at = sessions.indices.first(where: { !live[$0] && sessions[$0].sid == sid }),
                  let info = bsdInfo(member), startTime(info) >= sessions[at].start, info.pbi_status != 5 /* SZOMB */ else { continue }
            let name = withUnsafeBytes(of: info.pbi_comm) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
            let isGitMember = ElectronProcess.isGit(name)
            guard isGitMember || isOwnProgram(member) else {
                if sig != 0 { log("supervisor: pid \(member) (\(name)) in stella-engine's session isn't one of Stella's own programs; leaving it") }
                continue
            }
            members[at] += 1
            if isGitMember { count.git += 1 } else { count.others += 1 }
            guard sig != 0, isGitMember ? git : others else { continue }
            log("supervisor: pid \(member) (\(name)) Stella started outlived stella-engine; \(sig == SIGKILL ? "killing it" : "asking it to end")")
            kill(member, sig)
        }
        if prune { sessions = sessions.indices.filter { live[$0] || members[$0] > 0 }.map { sessions[$0] } }
        return count
    }

    /// After the engine is reaped, before its exit is reported (and so before the next start or the launcher's exit).
    /// When this launcher ended Stella (a start that never got ready, a quit or teardown that never finished) or the
    /// engine died from a signal (a crash, a kill), what its sessions still run (a hung host the engine couldn't end,
    /// a runtime an earlier start left) would keep Stella's single-instance lock from the next start: it is asked to
    /// end and, 3 s later, killed, except git, which is only asked to end and waited for up to 5 s more. When Stella
    /// quit by itself, only git it left (a fetch its quit didn't stop) is asked to end and waited for, so it can't race
    /// the next start's git; anything else is left (a runtime the next start reuses). Only git and Stella's own programs
    /// are ever signalled: an app Stella opened for the person and what a person's agent started are left running.
    private func endLeftInSession(signaled: Bool) {
        guard isEngine, engineStart != 0 else { return }
        hostsLock.lock()
        let ending = ended || signaled
        hostsLock.unlock()
        defer { ElectronProcess.signalSessions(0, git: false, others: false, prune: true) }
        var now = ElectronProcess.signalSessions(0, git: false, others: false)
        guard now.git > 0 || (ending && now.others > 0) else { return }
        ElectronProcess.signalSessions(SIGTERM, git: true, others: ending)
        if ending && now.others > 0 {
            let until = Date().addingTimeInterval(3)
            repeat {
                usleep(100_000)
                now = ElectronProcess.signalSessions(0, git: false, others: false)
            } while now.others > 0 && Date() < until
            if now.others > 0 { ElectronProcess.signalSessions(SIGKILL, git: false, others: true) }
        }
        let until = Date().addingTimeInterval(5)
        repeat {
            now = ElectronProcess.signalSessions(0, git: false, others: false)
            if now.git == 0 { break }
            usleep(100_000)
        } while Date() < until
        if now.git > 0 { log("supervisor: \(now.git) git process(es) Stella started still running after SIGTERM; leaving them") }
    }
    /// This launcher is ending it (terminate).
    func isEnding() -> Bool {
        hostsLock.lock()
        defer { hostsLock.unlock() }
        return ended
    }

    /// When the child was reaped, nil while it runs.
    func endedAt() -> Date? {
        reapLock.lock()
        defer { reapLock.unlock() }
        return reapedAt
    }
    private func isReaped() -> Bool {
        reapLock.lock()
        defer { reapLock.unlock() }
        return reaped
    }

    /// What the host last wrote to its status file: its furthest startup phase, its channel's state, and whether a
    /// reply was running when it last looked (fresh only while the host keeps rewriting the file).
    func readStatus() -> (phase: String, channel: String, turn: Bool) {
        guard let file = liveness.statusFile, let data = try? Data(contentsOf: file),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return ("", "", false) }
        let modified = (try? FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date) ?? nil
        let fresh = modified.map { Date().timeIntervalSince($0) <= 30 } ?? false
        return (json["phase"] as? String ?? "", json["channel"] as? String ?? "", fresh && (json["turn"] as? Bool) == true)
    }

    func channelSummary() -> String {
        writeLock.lock()
        defer { writeLock.unlock() }
        var out = "\(channelFd >= 0 ? "connected" : "not connected"), \(accepted) reconnection(s), \(refused) refused"
        if !lastRefused.isEmpty { out += "; last refused \(lastRefused)" }
        return out
    }

    /// Test roots only: ends the current connection from this end, as a lost channel would.
    func dropChannel() {
        writeLock.lock()
        let fd = channelFd
        writeLock.unlock()
        if fd >= 0 { shutdown(fd, SHUT_RDWR) }
    }

    static func disclaimResponsibility(_ attr: inout posix_spawnattr_t?) {
        typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else {
            log("supervisor: responsibility_spawnattrs_setdisclaim unavailable")
            return
        }
        let disclaim = unsafeBitCast(symbol, to: Disclaim.self)
        _ = disclaim(&attr, 1)
    }

    func send(_ object: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(0x0A)
        writeLock.lock()
        defer { writeLock.unlock() }
        let channelFd = self.channelFd
        guard channelFd >= 0 else { return }
        data.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let written = write(channelFd, raw.baseAddress! + offset, raw.count - offset)
                if written <= 0 { break }
                offset += written
            }
        }
    }

    func after(_ seconds: TimeInterval, _ name: String) {
        let events = self.events
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { events.post(.timer(name)) }
    }

    func drainOutputAfterExit() -> Bool {
        !outputPipe.readAvailable()
    }

    private func markReaped() {
        reapLock.lock()
        reaped = true
        reapedAt = Date()
        reapLock.unlock()
    }

    /// Signal the child unless it has already been reaped (its pid could be reused).
    private func signal(_ signal: Int32) {
        reapLock.lock()
        defer { reapLock.unlock() }
        if !reaped { kill(pid, signal) }
    }

    func terminate() {
        hostsLock.lock()
        ended = true
        hostsLock.unlock()
        signal(SIGTERM)
        DispatchQueue.global().asyncAfter(deadline: .now() + 8) { [weak self] in self?.signal(SIGKILL) }
    }

    func closeChannel() {
        writeLock.lock()
        let fd = channelFd
        let listened = listening
        listening = false
        writeLock.unlock()
        if fd >= 0 { shutdown(fd, SHUT_RDWR) }
        if listened {
            // The accept thread polls in 250 ms steps; it is done with the socket once it sees `listening` off.
            let listenFd = self.listenFd
            let path = liveness.socketPath
            DispatchQueue.global().asyncAfter(deadline: .now() + 1) {
                close(listenFd)
                if let path { unlink(path) }
            }
        }
        if let file = liveness.statusFile { unlink(file.path) }
        output.close()
    }
}
