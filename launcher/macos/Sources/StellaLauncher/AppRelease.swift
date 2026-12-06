import Foundation
import LauncherUI

/// Publisher signatures on app releases (launcher/common/app_release.h): the manifest's "release"
/// envelope and the upstream's notes on refs/notes/stella-release, with the ratchet shared with the app.
enum AppRelease {
    static let ratchetFile = "app-release-hybrid"
    static let lastFile = "app-release-last"
    static let sourceKind = "stella-app-source"
    static let bundleKind = "stella-app-bundle"
    static let notesRef = "refs/notes/stella-release"
    static let notesRefspec = "+refs/notes/stella-release:refs/notes/stella-release"

    static var allowEnvironmentKey = !Deployment.published

    static let pins: String = {
        var pins = Deployment.appReleasePublicKey
        let override = ProcessInfo.processInfo.environment["STELLA_APP_RELEASE_PUBLIC_KEY"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if allowEnvironmentKey && !override.isEmpty { pins += " " + override }
        if sar_pins_valid(pins) == 0 {
            log("release: the pinned app release key is malformed; every signed app release is refused")
        }
        return pins
    }()

    static var on: Bool { pins.contains { !$0.isWhitespace && $0 != "," } }

    struct Statement {
        let keyId: String
        let branch: String
        let commit: String
        let tree: String
        let issuedAt: Int64
        let archiveSha256: String
        let historySha256: String

        init(_ s: SarStatement) {
            var s = s
            func text<T>(_ field: inout T) -> String {
                withUnsafeBytes(of: &field) { String(cString: $0.bindMemory(to: CChar.self).baseAddress!) }
            }
            keyId = text(&s.key_id)
            branch = text(&s.branch)
            commit = text(&s.commit)
            tree = text(&s.tree)
            issuedAt = Int64(s.issued_at)
            archiveSha256 = text(&s.archive_sha256)
            historySha256 = text(&s.history_sha256)
        }
    }

    enum Verdict {
        case absent
        case valid(Statement)
        case invalid(String)
    }

    private static func verdict(_ result: Int32, _ statement: SarStatement, _ why: [CChar]) -> Verdict {
        switch result {
        case 1: return .valid(Statement(statement))
        case 0: return .absent
        default: return .invalid(String(cString: why))
        }
    }

    static func checkManifest(_ data: Data, platform: String, branch: String) -> Verdict {
        var statement = SarStatement()
        var why = [CChar](repeating: 0, count: 512)
        let bytes = [CChar](data.map { CChar(bitPattern: $0) }) + [0]
        let result = sar_check_manifest(bytes, data.count, pins, platform, branch, &statement, &why, why.count)
        return verdict(result, statement, why)
    }

    static func checkNote(_ note: String?, commit: String, tree: String, branch: String?) -> Verdict {
        var statement = SarStatement()
        var why = [CChar](repeating: 0, count: 512)
        let result = sar_check_note(note, pins, commit, tree, branch, &statement, &why, why.count)
        return verdict(result, statement, why)
    }

    /// A ratchet file that is there, or that can't be told not to be, counts as there.
    static func present(_ dir: URL) -> Bool {
        var info = stat()
        if stat(dir.appendingPathComponent(ratchetFile).path, &info) == 0 { return true }
        return errno != ENOENT && errno != ENOTDIR
    }

    static func engaged(_ paths: LauncherPaths) -> Bool {
        present(paths.root) || present(paths.app.appendingPathComponent(".git"))
    }

    static func read(_ dir: URL, _ name: String) throws -> String? {
        let path = dir.appendingPathComponent(name).path
        let fd = open(path, O_RDONLY | O_CLOEXEC)
        if fd < 0 {
            if errno == ENOENT || errno == ENOTDIR { return nil }
            throw LauncherError("\(path) can't be read: \(String(cString: strerror(errno)))")
        }
        defer { close(fd) }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = Darwin.read(fd, &buffer, buffer.count)
            if n < 0 { throw LauncherError("\(path) can't be read: \(String(cString: strerror(errno)))") }
            if n == 0 { break }
            data.append(contentsOf: buffer[0..<n])
        }
        return String(decoding: data, as: UTF8.self)
    }

    static func write(_ dir: URL, _ name: String, _ text: String) throws {
        let path = dir.appendingPathComponent(name).path
        let tmp = "\(path).tmp-\(getpid())"
        let fd = open(tmp, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, 0o644)
        guard fd >= 0 else { throw LauncherError("could not write \(tmp): \(String(cString: strerror(errno)))") }
        let bytes = Array(text.utf8)
        var off = 0
        var ok = true
        while off < bytes.count {
            let n = bytes[off...].withUnsafeBufferPointer { Darwin.write(fd, $0.baseAddress, $0.count) }
            if n <= 0 { ok = false; break }
            off += n
        }
        if ok && fsync(fd) != 0 { ok = false }
        close(fd)
        if ok && rename(tmp, path) != 0 { ok = false }
        guard ok else {
            let reason = String(cString: strerror(errno))
            unlink(tmp)
            throw LauncherError("could not write \(path): \(reason)")
        }
        let dirFd = open(dir.path, O_RDONLY)
        if dirFd >= 0 {
            fsync(dirFd)
            close(dirFd)
        }
    }

    private static func owned(_ text: UnsafeMutablePointer<CChar>?) -> String {
        guard let text else { return "" }
        defer { free(text) }
        return String(cString: text)
    }

    private static func record(_ dir: URL, _ statement: Statement, kind: String) throws {
        if !present(dir) { try write(dir, ratchetFile, owned(sar_ratchet_line(statement.keyId))) }
        let last = try read(dir, lastFile)
        let raised = owned(sar_last_raise(last, kind, statement.branch, statement.issuedAt))
        if raised != last { try write(dir, lastFile, raised) }
    }

    /// Refuses a statement older than the last one of its kind taken here, otherwise records it (launcher
    /// root, and the git dir once there is one) before the version is applied.
    static func accept(_ statement: Statement, kind: String, paths: LauncherPaths) throws {
        let gitDir = paths.app.appendingPathComponent(".git")
        var dirs = [paths.root]
        if FileManager.default.fileExists(atPath: gitDir.path) { dirs.append(gitDir) }
        for dir in dirs {
            let last = try read(dir, lastFile)
            if sar_last_allows(last, kind, statement.branch, statement.issuedAt) == 0 {
                throw LauncherError("The app release \(statement.commit.prefix(12)) was signed before the last one taken here; refusing to go back to it.")
            }
        }
        for dir in dirs { try record(dir, statement, kind: kind) }
        log("release: \(statement.commit.prefix(12)) carries a valid post-quantum release signature (\(kind), key \(statement.keyId))")
    }

    /// Carries the ratchet and the last-taken lines both ways between the launcher root and the git dir.
    static func sync(_ paths: LauncherPaths) throws {
        let gitDir = paths.app.appendingPathComponent(".git")
        guard FileManager.default.fileExists(atPath: gitDir.path) else { return }
        for (from, to) in [(paths.root, gitDir), (gitDir, paths.root)] {
            if present(from) && !present(to) {
                let line = (try? read(from, ratchetFile)).flatMap { $0?.isEmpty == false ? $0 : nil } ?? "ed25519+mldsa65\n"
                try write(to, ratchetFile, line)
            }
            if let theirs = try read(from, lastFile) {
                let ours = try read(to, lastFile)
                let merged = owned(sar_last_merge(ours, theirs))
                if merged != ours { try write(to, lastFile, merged) }
            }
        }
    }

    /// Fetches the upstream's release notes into gitDir; a remote without them is not an error.
    static func fetchNotes(git: GitTool, gitDir: URL, target: String, url: String, env: [String: String], cwd: URL) throws {
        do {
            _ = try git.runNet(["--git-dir", gitDir.path, "fetch", "-q", "--no-tags", target, notesRefspec],
                               cwd: cwd, extraEnv: env, url: url)
        } catch {
            let detail = "\(error)"
            if detail.contains("couldn't find remote ref") || detail.contains("no such ref was fetched") { return }
            throw error
        }
    }

    static func checkCommit(git: GitTool, gitDir: URL, commit: String, branch: String?, cwd: URL) throws -> Verdict {
        let gd = ["--git-dir", gitDir.path]
        let tree = try git.run(gd + ["rev-parse", "--verify", "\(commit)^{tree}"], cwd: cwd)
        let shown = try git.raw(gd + ["notes", "--ref=\(notesRef)", "show", commit], cwd: cwd)
        var note: String? = nil
        if shown.code == 0 {
            note = shown.stdout
        } else if !shown.stderr.contains("no note found") {
            throw LauncherError("Could not read \(commit.prefix(12))'s release note: \(shown.stderr.trimmingCharacters(in: .whitespacesAndNewlines))")
        }
        return checkNote(note, commit: commit, tree: tree, branch: branch)
    }

    /// Throws unless commit may be taken from the upstream, given its note in gitDir.
    static func requireSource(git: GitTool, gitDir: URL, commit: String, branch: String?, verifiedAlready: Bool,
                              paths: LauncherPaths, cwd: URL) throws {
        guard on else { return }
        switch try checkCommit(git: git, gitDir: gitDir, commit: commit, branch: branch, cwd: cwd) {
        case let .invalid(why):
            throw LauncherError("The release note on \(commit.prefix(12)) is refused: \(why)")
        case let .valid(statement):
            try accept(statement, kind: sourceKind, paths: paths)
        case .absent:
            if !verifiedAlready && engaged(paths) {
                throw LauncherError("The app release \(commit.prefix(12)) has no valid post-quantum release signature, which every release needs here now.")
            }
        }
    }
}