import Foundation
import LauncherUI

extension TreeSigner {
    /// Signs `commit`'s tree ahead of a move onto it (Stella's sign-commit, InterruptedMove.advance):
    /// once HEAD gets there the version is already signed, so a move cut short after git moved the
    /// branch never reads as changed outside Stella. Same trust as signHead: what Stella is about to
    /// move to.
    @discardableResult
    func signCommit(git: GitTool, app: URL, commit: String) throws -> String {
        guard !commit.isEmpty, !commit.hasPrefix("-") else { throw LauncherError("No commit to sign.") }
        let resolved = try git.raw(["rev-parse", "--verify", "--quiet", "\(commit)^{commit}"], cwd: app)
        let sha = resolved.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        guard resolved.code == 0, !sha.isEmpty else { throw LauncherError("\(commit.prefix(12)) is not a commit here.") }
        let tree = try git.run(["rev-parse", "\(sha)^{tree}"], cwd: app)
        if isSigned(git: git, app: app, commit: sha, tree: tree) { return sha }
        let note = try signature(tree: tree)
        try git.run(["notes", "--ref", TreeSigner.notesRef, "add", "-f", "-m", note, sha],
                    cwd: app, extraEnv: GitTool.identityEnv)
        log("signing: signed \(sha.prefix(12)) tree \(tree.prefix(12)) ahead of the move onto it")
        return sha
    }

    func commitIsSigned(git: GitTool, app: URL, commit: String) -> Bool {
        guard let tree = try? git.raw(["rev-parse", "--verify", "--quiet", "\(commit)^{tree}"], cwd: app),
              tree.code == 0
        else { return false }
        let name = tree.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return !name.isEmpty && isSigned(git: git, app: app, commit: commit, tree: name)
    }
}

/// Moves of the checkout cut short.
///
/// `<git common dir>/stella-apply-journal.json` (app-source-service.ts ApplyJournal) is written before
/// a move of HEAD starts, `{"from","to","phase","dirty","at"[,"receipt"]}`, and removed once the move
/// was kept or put back. Stella (and `advance`) sign `to` before writing it, so a move they made runs
/// between two signed versions. One cut short (Stella ended mid-move, the Mac shut down) leaves the
/// journal and a checkout part `from`, part `to`: the launcher settles it (`settle`) before it looks
/// for changes made outside Stella, so Stella's own half-done move is never offered as one, nor kept
/// as a mix of two versions.
enum InterruptedMove {
    /// The journal as source_keeper.h reads it (sk_journal_parse).
    final class Journal {
        var raw = SkJournal()
        var from: String { String(cString: raw.from) }
        var to: String { String(cString: raw.to) }
        var phase: String { String(cString: raw.phase) }
        deinit { sk_journal_free(&raw) }

        func isDirty(_ path: String) -> Bool { sk_journal_dirty(&raw, path) != 0 }
    }

    /// A path git printed, relative to the checkout or absolute.
    private static func here(_ printed: String, app: URL) -> URL {
        printed.hasPrefix("/") ? URL(fileURLWithPath: printed) : app.appendingPathComponent(printed)
    }

    private static func journalURL(git: GitTool, app: URL) throws -> URL {
        here(try git.run(["rev-parse", "--git-common-dir"], cwd: app), app: app)
            .appendingPathComponent(SK_APPLY_JOURNAL_FILE)
    }

    /// The journal, or nil when there is none (or it can't be read: Stella logs and drops it too).
    static func read(git: GitTool, app: URL) throws -> Journal? {
        guard let data = try? Data(contentsOf: try journalURL(git: git, app: app)) else { return nil }
        let journal = Journal()
        let read = data.withUnsafeBytes { bytes in
            sk_journal_parse(bytes.bindMemory(to: CChar.self).baseAddress, bytes.count, &journal.raw)
        }
        guard read != 0 else {
            log("settle: the apply journal can't be read; leaving it to Stella")
            return nil
        }
        return journal
    }

    private static func write(git: GitTool, app: URL, from: String, to: String) throws {
        guard let text = sk_journal_text(from, to, Date().timeIntervalSince1970 * 1000) else { return }
        defer { free(text) }
        try Data(String(cString: text).utf8).write(to: try journalURL(git: git, app: app), options: .atomic)
    }

    private static func remove(git: GitTool, app: URL) {
        guard let url = try? journalURL(git: git, app: app) else { return }
        do { try FileManager.default.removeItem(at: url) } catch let error as NSError {
            if error.code != NSFileNoSuchFileError { log("settle: could not remove \(url.path): \(error)") }
        }
    }

    /// git with paths after "--" in batches.
    private static func gitPaths(_ git: GitTool, app: URL, _ head: [String], _ paths: [String],
                                 env: [String: String] = [:]) throws {
        var at = 0
        while at < paths.count {
            let end = min(at + 200, paths.count)
            try git.run(head + ["--"] + Array(paths[at..<end]), cwd: app, extraEnv: env)
            at = end
        }
    }

    /// git's -z output split at its NULs.
    private static func nulList(_ git: GitTool, app: URL, _ args: [String], env: [String: String] = [:]) throws -> [String] {
        let result = try git.raw(args, cwd: app, extraEnv: env)
        guard result.code == 0 else { throw LauncherError("git \(args.first ?? "") failed: \(result.stderr)") }
        var fields = result.stdout.components(separatedBy: "\0")
        if fields.last == "" { fields.removeLast() }
        return fields
    }

    /// A move cut short can leave git's lock files behind (git ended mid-write): nothing else runs
    /// git here now (the launcher holds Stella's lock), and they would make every git step fail.
    private static func removeStaleLocks(git: GitTool, app: URL) throws {
        let gitDir = here(try git.run(["rev-parse", "--absolute-git-dir"], cwd: app), app: app)
        var locks = [gitDir.appendingPathComponent("index.lock"), gitDir.appendingPathComponent("HEAD.lock")]
        if let branch = try? git.run(["symbolic-ref", "-q", "HEAD"], cwd: app), !branch.isEmpty {
            locks.append(gitDir.appendingPathComponent(branch + ".lock"))
        }
        for lock in locks where FileManager.default.fileExists(atPath: lock.path) {
            if (try? FileManager.default.removeItem(at: lock)) != nil {
                log("settle: removed \(lock.path) left by the interrupted move")
            }
        }
    }

    /// Each index entry's blob by path, from `ls-files -s -z` output.
    private static func indexBlobs(_ listed: [String]) -> [String: String] {
        var blobs: [String: String] = [:]
        var blob = [CChar](repeating: 0, count: 65)
        for line in listed {
            var path: UnsafePointer<CChar>?
            line.withCString { text in
                if sk_index_entry(text, &blob, &path) != 0, let path { blobs[String(cString: path)] = String(cString: blob) }
            }
        }
        return blobs
    }

    /// Whether the file at `path` holds a strict prefix of `blob`'s content as git checks it out
    /// (filters applied): a file git was still writing when it was stopped. Its content is in git.
    private static func partialWrite(_ git: GitTool, app: URL, _ path: String, of blob: String) -> Bool {
        guard !blob.isEmpty else { return false }
        let url = app.appendingPathComponent(path)
        guard let type = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.type] as? FileAttributeType,
              type == .typeRegular,
              let data = try? Data(contentsOf: url),
              let full = try? git.raw(["cat-file", "--filters", "--path=\(path)", blob], cwd: app),
              full.code == 0
        else { return false }
        return data.count < full.stdoutBytes.count && full.stdoutBytes.prefix(data.count) == data
    }

    /// What each of `paths` holds in the working tree now, as git would store it (filters applied, a
    /// symlink as its target): a scratch copy of the index takes them in. Absent files get "".
    private static func workingBlobs(_ git: GitTool, app: URL, _ paths: [String]) throws -> [String] {
        let fm = FileManager.default
        let index = here(try git.run(["rev-parse", "--git-path", "index"], cwd: app), app: app)
        let scratch = URL(fileURLWithPath: index.path + ".stella-settle-\(getpid())")
        try? fm.removeItem(at: scratch)
        defer { try? fm.removeItem(at: scratch) }
        if fm.fileExists(atPath: index.path) { try fm.copyItem(at: index, to: scratch) }
        let env = ["GIT_INDEX_FILE": scratch.path]
        try gitPaths(git, app: app, ["update-index", "--add", "--remove", "--replace"], paths, env: env)
        let blobs = indexBlobs(try nulList(git, app: app, ["ls-files", "-s", "-z"], env: env))
        return paths.map { blobs[$0] ?? "" }
    }

    /// Settles a move of the checkout that was cut short, before the outside-changes check. Only a
    /// move between two signed versions (both ends verified now) is settled: every path it touches
    /// that holds exactly one end's content (or is missing) goes to the end the move settles on
    /// (`from` for a torn or half-taken-back move, `to` once the branch got there); a path holding
    /// anything else is someone's edit and is kept, so the check shows it; paths that had edits of
    /// their own before the move ("dirty") are never touched. The journal goes once the move is
    /// settled, unless Stella still owes its receipt (it writes that at launch, then drops it).
    static func settle(git: GitTool, signer: TreeSigner, app: URL) {
        var journal: Journal?
        do {
            guard let j = try read(git: git, app: app) else { return }
            journal = j
            let head = try git.run(["rev-parse", "HEAD"], cwd: app)
            var step = sk_settle_step(&j.raw, head, -1, -1)
            if step == SK_SETTLE_CHECK_SIGNATURES {
                step = sk_settle_step(&j.raw, head, signer.commitIsSigned(git: git, app: app, commit: j.from) ? 1 : 0,
                                      signer.commitIsSigned(git: git, app: app, commit: j.to) ? 1 : 0)
            }
            if step == SK_SETTLE_KEPT {
                log("settle: Stella's move \(j.from.prefix(12)) -> \(j.to.prefix(12)) went in; Stella finishes it")
                return
            }
            guard step != SK_SETTLE_NOT_AN_END else {
                log("settle: HEAD \(head.prefix(12)) is neither end of the move \(j.from.prefix(12)) -> \(j.to.prefix(12)); nothing of it to settle")
                return
            }
            guard step != SK_SETTLE_UNSIGNED else {
                log("settle: the move \(j.from.prefix(12)) -> \(j.to.prefix(12)) isn't between two signed versions; leaving it to the check")
                return
            }
            let targetIsFrom = step == SK_SETTLE_ON_FROM
            let target = targetIsFrom ? j.from : j.to
            try removeStaleLocks(git: git, app: app)
            let raw = try nulList(git, app: app, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", j.from, j.to])
            var paths: [String] = [], fromBlobs: [String] = [], toBlobs: [String] = []
            var fb = [CChar](repeating: 0, count: 65), tb = [CChar](repeating: 0, count: 65)
            // ":<mode> <mode> <from blob> <to blob> <status>", then the path.
            var index = 0
            while index + 1 < raw.count {
                let file = raw[index + 1]
                let parsed = sk_raw_diff_blobs(raw[index], &fb, &tb)
                index += 2
                guard parsed != 0, !j.isDirty(file) else { continue }
                paths.append(file)
                fromBlobs.append(String(cString: fb))
                toBlobs.append(String(cString: tb))
            }
            let now = paths.isEmpty ? [] : try workingBlobs(git, app: app, paths)
            let indexed = indexBlobs(try nulList(git, app: app, ["ls-files", "-s", "-z"]))
            var ours: [String] = [], oursRestore: [String] = [], oursRemove: [String] = []
            var theirsRestore: [String] = [], kept: [String] = []
            for (i, file) in paths.enumerated() {
                let t = targetIsFrom ? fromBlobs[i] : toBlobs[i]
                let o = targetIsFrom ? toBlobs[i] : fromBlobs[i]
                let n = now[i]
                let inIndex = indexed[file]
                var what = sk_settle_path(n, t, o, inIndex, -1)
                if what == SK_PATH_CHECK_PARTIAL {
                    let partial = partialWrite(git, app: app, file, of: o) || partialWrite(git, app: app, file, of: t)
                    what = sk_settle_path(n, t, o, inIndex, partial ? 1 : 0)
                }
                if what == SK_PATH_KEPT || what == SK_PATH_KEPT_RESTORE {
                    kept.append(file)
                    if what == SK_PATH_KEPT_RESTORE { theirsRestore.append(file) }
                    continue
                }
                ours.append(file)
                if what == SK_PATH_OURS_RESTORE { oursRestore.append(file) } else if what == SK_PATH_OURS_REMOVE { oursRemove.append(file) }
            }
            if head != target { try git.run(["reset", "--quiet", "--soft", target], cwd: app) }
            let literal = ["GIT_LITERAL_PATHSPECS": "1"]
            try gitPaths(git, app: app, ["restore", "--source=\(target)", "--staged", "--worktree"], oursRestore, env: literal)
            try gitPaths(git, app: app, ["restore", "--source=\(target)", "--staged"], theirsRestore, env: literal)
            let fm = FileManager.default
            for file in oursRemove {
                let url = app.appendingPathComponent(file)
                try? fm.removeItem(at: url)
                // Folders the move made for it, now empty.
                var dir = url.deletingLastPathComponent()
                while dir.path.count > app.path.count,
                      (try? fm.contentsOfDirectory(atPath: dir.path))?.isEmpty == true,
                      (try? fm.removeItem(at: dir)) != nil {
                    dir = dir.deletingLastPathComponent()
                }
            }
            // Settled once HEAD is the target, every touched path's index entry is the target's, and
            // every path of ours holds the target's content.
            var off: [String] = []
            let settled = try git.run(["rev-parse", "HEAD"], cwd: app) == target
            if settled && !paths.isEmpty {
                let touched = Set(paths), oursSet = Set(ours)
                off += try nulList(git, app: app, ["diff", "--cached", "--name-only", "-z", "--no-renames", target])
                    .filter { touched.contains($0) }
                off += try nulList(git, app: app, ["diff", "--name-only", "-z", "--no-renames"])
                    .filter { oursSet.contains($0) }
                off += oursRemove.filter {
                    (try? fm.attributesOfItem(atPath: app.appendingPathComponent($0).path)) != nil
                }
            }
            guard settled, off.isEmpty else {
                log("settle: the move \(j.from.prefix(12)) -> \(j.to.prefix(12)) is still not settled\(off.first.map { ": \($0)" } ?? ""); leaving it to the check")
                return
            }
            log("settle: Stella's move \(j.from.prefix(12)) -> \(j.to.prefix(12)) (\(j.phase)) was cut short; settled on \(targetIsFrom ? "from" : "to") \(target.prefix(12)): \(oursRestore.count + oursRemove.count) file(s) put back, \(ours.count - oursRestore.count - oursRemove.count) already there, \(kept.count) with other edits kept")
            if let first = kept.first { log("settle: kept edits in \(first)\(kept.count > 1 ? " and more" : "")") }
            if sk_settle_drops_journal(step, j.raw.has_receipt) != 0 { remove(git: git, app: app) }
        } catch {
            log("settle: could not settle the move \(journal.map { "\($0.from.prefix(12)) -> \($0.to.prefix(12))" } ?? ""): \(error)")
        }
    }

    /// Fast-forwards HEAD to `to` (a descendant) and signs it. `to` is signed and the move journaled
    /// before git touches a file, as Stella's own moves are: one cut short is settled at the next
    /// start (`settle`). Not while an earlier move is still unsettled (its journal would be lost).
    static func advance(git: GitTool, signer: TreeSigner, app: URL, to: String) throws {
        if try read(git: git, app: app) != nil {
            throw LauncherError("An earlier move of Stella's files is still being finished.")
        }
        let from = try git.run(["rev-parse", "HEAD"], cwd: app)
        try signer.signCommit(git: git, app: app, commit: to)
        try write(git: git, app: app, from: from, to: to)
        let moved = try git.raw(["merge", "--ff-only", "--quiet", to], cwd: app)
        guard moved.code == 0 else {
            // git refused before or after writing files: put back what it wrote.
            settle(git: git, signer: signer, app: app)
            throw LauncherError("git merge failed: \(moved.stderr.trimmingCharacters(in: .whitespacesAndNewlines))")
        }
        try signer.signHead(git: git, app: app, expected: to)
        remove(git: git, app: app)
    }
}
