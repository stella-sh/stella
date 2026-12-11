import Foundation
import LauncherUI

/// Publisher signatures on app releases (launcher/common/app_release.h): the manifest's "release"
/// envelope and the upstream's notes on refs/notes/stella-release, under the record in the launcher root
/// that the app shares.
enum AppRelease {
    static let sourceKind = "stella-app-source"
    static let bundleKind = "stella-app-bundle"
    static let notesRef = "refs/notes/stella-release"
    static let notesRefspec = "+refs/notes/stella-release:refs/notes/stella-release"

    static let pins: String = {
        var pins = Deployment.appReleasePublicKey
        if !Deployment.published {
            let override = ProcessInfo.processInfo.environment["STELLA_APP_RELEASE_PUBLIC_KEY"]?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !override.isEmpty { pins += " " + override }
        }
        if sar_pins_valid(pins) == 0 {
            log("release: the pinned app release key is malformed; every signed app release is refused")
        }
        return pins
    }()

    static var on: Bool { sar_pins_present(pins) != 0 }

    /// Set when a verified bundle manifest has no bundle for this platform: the clone that replaces it must be
    /// signed and contain this commit.
    static var cloneRequires: String?

    struct Statement {
        let raw: SarStatement
        let keyId: String
        let branch: String
        let commit: String
        let tree: String
        let generation: Int64
        let archiveSha256: String
        let historySha256: String
        let engine: (version: String, sha256: String, member: String?)?

        init(_ s: SarStatement) {
            raw = s
            var s = s
            func text<T>(_ field: inout T) -> String {
                withUnsafeBytes(of: &field) { String(cString: $0.bindMemory(to: CChar.self).baseAddress!) }
            }
            keyId = text(&s.key_id)
            branch = text(&s.branch)
            commit = text(&s.commit)
            tree = text(&s.tree)
            generation = Int64(s.generation)
            archiveSha256 = text(&s.archive_sha256)
            historySha256 = text(&s.history_sha256)
            if s.engine != 0 {
                let member = text(&s.engine_member)
                engine = (text(&s.engine_version), text(&s.engine_sha256), member.isEmpty ? nil : member)
            } else {
                engine = nil
            }
        }
    }

    enum Verdict {
        case absent
        case valid(Statement)
        case invalid(String)

        var code: Int32 {
            switch self {
            case .absent: return 0
            case .valid: return 1
            case .invalid: return -1
            }
        }
    }

    private static func verdict(_ result: Int32, _ statement: SarStatement, _ why: [CChar]) -> Verdict {
        switch result {
        case 1: return .valid(Statement(statement))
        case 0: return .absent
        default: return .invalid(String(cString: why))
        }
    }

    private static let namespaceLock = NSLock()
    private static var handedNamespace: String?

    /// Remembers the namespace of an upstream remote this launcher was handed (bootstrap or --source).
    static func noteRemote(_ url: String) {
        var buffer = [CChar](repeating: 0, count: 96)
        guard sar_namespace_from_url(url, &buffer, buffer.count) != 0 else { return }
        namespaceLock.lock()
        handedNamespace = String(cString: buffer)
        namespaceLock.unlock()
    }

    /// The install's namespace: its configured upstream remote first, then the remote it was handed.
    static func namespace(git: GitTool?, paths: LauncherPaths) -> String? {
        if let git, FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path),
           let url = try? git.run(["config", "--get", "remote.\(Pins.upstreamRemoteName).url"], cwd: paths.app) {
            var buffer = [CChar](repeating: 0, count: 96)
            if sar_namespace_from_url(url.trimmingCharacters(in: .whitespacesAndNewlines), &buffer, buffer.count) != 0 {
                return String(cString: buffer)
            }
        }
        namespaceLock.lock()
        defer { namespaceLock.unlock() }
        return handedNamespace
    }

    static func checkManifest(_ data: Data, platform: String, namespace: String?, branch: String) -> Verdict {
        var statement = SarStatement()
        var why = [CChar](repeating: 0, count: 512)
        let bytes = [CChar](data.map { CChar(bitPattern: $0) }) + [0]
        let result = sar_check_manifest(bytes, data.count, pins, platform, namespace, branch, &statement, &why, why.count)
        return verdict(result, statement, why)
    }

    static func checkNote(_ note: String?, namespace: String?, commit: String, tree: String, branch: String) -> Verdict {
        var statement = SarStatement()
        var why = [CChar](repeating: 0, count: 512)
        let result = sar_check_note(note, pins, namespace, commit, tree, branch, &statement, &why, why.count)
        return verdict(result, statement, why)
    }

    static func engaged(_ paths: LauncherPaths) -> Bool { sar_engaged(paths.root.path) != 0 }

    /// Throws unless a release with this verdict may be taken; with apply, raises the shared record to it first.
    static func admit(commit: String, branch: String, verdict: Verdict, kind: String, apply: Bool, git: GitTool?,
                      paths: LauncherPaths) throws {
        if case let .invalid(why) = verdict {
            throw LauncherError("The app release \(commit.prefix(12)) is refused: \(why)")
        }
        var raw = SarStatement()
        if case let .valid(statement) = verdict { raw = statement.raw }
        var why = [CChar](repeating: 0, count: 512)
        let ns = namespace(git: git, paths: paths)
        if sar_admit(paths.root.path, pins, ns, branch, verdict.code, &raw, apply ? 1 : 0, &why, why.count) != 0 {
            throw LauncherError("The app release \(commit.prefix(12)) is refused: \(String(cString: why))")
        }
        if apply, case let .valid(statement) = verdict {
            log("release: \(commit.prefix(12)) carries a valid post-quantum release signature (\(kind), key \(statement.keyId), generation \(statement.generation))")
        }
    }

    /// Fetches the upstream's release notes into gitDir when it publishes them.
    static func fetchNotes(git: GitTool, gitDir: URL, target: String, url: String, env: [String: String], cwd: URL) throws {
        let listed = try git.runNet(["--git-dir", gitDir.path, "ls-remote", target, notesRef], cwd: cwd, extraEnv: env, url: url)
        guard listed.contains(notesRef) else { return }
        _ = try git.runNet(["--git-dir", gitDir.path, "fetch", "-q", "--no-tags", target, notesRefspec],
                           cwd: cwd, extraEnv: env, url: url)
    }

    static func checkCommit(git: GitTool, gitDir: URL, commit: String, branch: String, paths: LauncherPaths,
                            cwd: URL) throws -> Verdict {
        guard on else { return .absent }
        let gd = ["--git-dir", gitDir.path]
        let tree = try git.run(gd + ["rev-parse", "--verify", "\(commit)^{tree}"], cwd: cwd)
        let listed = try git.run(gd + ["notes", "--ref=\(notesRef)", "list"], cwd: cwd)
        var note: String? = nil
        for line in listed.split(separator: "\n") {
            let parts = line.split(separator: " ")
            if parts.count == 2 && parts[1] == commit {
                note = try git.run(gd + ["cat-file", "blob", String(parts[0])], cwd: cwd)
                break
            }
        }
        return checkNote(note, namespace: namespace(git: git, paths: paths), commit: commit, tree: tree, branch: branch)
    }

    /// Throws unless commit may be taken from the upstream, given its note in gitDir. verifiedAlready: a
    /// verified bundle manifest covers commit.
    static func requireSource(git: GitTool, gitDir: URL, commit: String, branch: String, verifiedAlready: Bool,
                              apply: Bool, paths: LauncherPaths, cwd: URL) throws {
        let verdict = try checkCommit(git: git, gitDir: gitDir, commit: commit, branch: branch, paths: paths, cwd: cwd)
        if case let .invalid(why) = verdict {
            throw LauncherError("The release note on \(commit.prefix(12)) is refused: \(why)")
        }
        if case .absent = verdict, verifiedAlready { return }
        try admit(commit: commit, branch: branch, verdict: verdict, kind: sourceKind, apply: apply, git: git, paths: paths)
    }

    /// After the ratchet, a commit Stella goes back to must carry a valid release note or sit on top of one
    /// along its first parents (this install's own changes).
    static func knownGoodAllowed(git: GitTool, commit: String, branch: String, paths: LauncherPaths) -> Bool {
        guard engaged(paths) else { return true }
        guard on else { return false }
        let gitDir = paths.app.appendingPathComponent(".git")
        guard let list = try? git.run(["--git-dir", gitDir.path, "rev-list", "--first-parent", "-n", "300", commit],
                                      cwd: paths.app) else { return false }
        for line in list.split(separator: "\n") {
            if case .valid = (try? checkCommit(git: git, gitDir: gitDir, commit: String(line), branch: branch, paths: paths,
                                               cwd: paths.app)) ?? .absent {
                return true
            }
        }
        return false
    }
}