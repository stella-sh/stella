import Foundation
import LauncherUI

struct GitTool {
    let bin: String
    let root: URL?
    let baseEnv: [String: String]
    var ceiling: String? = nil

    var runtimeEnv: [String: String] {
        guard let root else { return ["STELLA_GIT_BIN": bin] }
        return [
            "STELLA_GIT_BIN": bin,
            "LOCAL_GIT_DIRECTORY": root.path,
            "GIT_EXEC_PATH": root.appendingPathComponent("libexec/git-core").path,
            "GIT_TEMPLATE_DIR": root.appendingPathComponent("share/git-core/templates").path,
        ]
    }

    func raw(_ args: [String], cwd: URL?, extraEnv: [String: String] = [:]) throws -> ShellResult {
        var env = baseEnv
        for (key, value) in runtimeEnv where key != "STELLA_GIT_BIN" && key != "LOCAL_GIT_DIRECTORY" {
            env[key] = value
        }
        env["GIT_TERMINAL_PROMPT"] = "0"
        // GIT_TERMINAL_PROMPT only stops the terminal prompt: a credential helper (osxkeychain from
        // Apple's git, Git Credential Manager) or GIT_ASKPASS/SSH_ASKPASS could still open a window on a
        // 401 and wait on it. No credential helper, no askpass, GCM never interactive: the token goes in
        // http.extraHeader, and a 401 fails with git's own error. Same as the app's git
        // (packages/node-shared/app-source/git-env.ts).
        env["GIT_ASKPASS"] = ""
        env["SSH_ASKPASS"] = ""
        env["SSH_ASKPASS_REQUIRE"] = "never"
        env["GCM_INTERACTIVE"] = "never"
        let ours = "'credential.helper=' 'credential.interactive=never' 'core.askPass='"
        if let inherited = env["GIT_CONFIG_PARAMETERS"],
           !inherited.trimmingCharacters(in: .whitespaces).isEmpty {
            env["GIT_CONFIG_PARAMETERS"] = inherited + " " + ours
        } else {
            env["GIT_CONFIG_PARAMETERS"] = ours
        }        // An app folder without .git (a first install's app bundle, before
        // hydration) must not find a repository above it.
        if let ceiling { env["GIT_CEILING_DIRECTORIES"] = ceiling }
        for (key, value) in extraEnv { env[key] = value }
        return try Shell.run(bin, args, cwd: cwd, env: env)
    }

    @discardableResult
    func run(_ args: [String], cwd: URL?, extraEnv: [String: String] = [:]) throws -> String {
        let result = try raw(args, cwd: cwd, extraEnv: extraEnv)
        guard result.code == 0 else {
            let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw LauncherError("git \(args.first ?? "") failed: \(detail.isEmpty ? "exit \(result.code)" : detail)")
        }
        return result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    @discardableResult
    func runNet(_ args: [String], cwd: URL?, extraEnv: [String: String] = [:], url: String) throws -> String {
        var env = extraEnv
        env["GIT_HTTP_LOW_SPEED_LIMIT"] = "1000"
        env["GIT_HTTP_LOW_SPEED_TIME"] = "60"
        let result = try raw(args, cwd: cwd, extraEnv: env)
        guard result.code == 0 else {
            let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            let message = "git \(args.first(where: { !$0.hasPrefix("-") && !$0.hasPrefix("/") }) ?? "") failed: \(detail.isEmpty ? "exit \(result.code)" : detail)"
            if Net.outputTransient(result.stderr) {
                throw RetryableError(kind: .network, description: message, url: URL(string: url))
            }
            throw LauncherError(message)
        }
        return result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static let identityEnv: [String: String] = [
        "GIT_AUTHOR_NAME": "Stella",
        "GIT_AUTHOR_EMAIL": "stella@localhost",
        "GIT_COMMITTER_NAME": "Stella",
        "GIT_COMMITTER_EMAIL": "stella@localhost",
    ]
}

struct Runtimes {
    let bunBin: URL
    let bunVersion: String
    let git: GitTool
}

enum Install {
    static func plannedGit(paths: LauncherPaths, baseEnv: [String: String]) -> GitTool {
        let root = paths.runtimes.appendingPathComponent("git-\(Pins.gitVersion)")
        return GitTool(bin: root.appendingPathComponent("bin/git").path, root: root, baseEnv: baseEnv,
                       ceiling: paths.root.path)
    }

    static func ensureGit(paths: LauncherPaths, baseEnv: [String: String], progress: (String) -> Void) throws -> GitTool {
        gitLock.lock()
        defer { gitLock.unlock() }
        let planned = plannedGit(paths: paths, baseEnv: baseEnv)
        guard let root = planned.root else { return planned }
        let bin = URL(fileURLWithPath: planned.bin)
        if FileManager.default.isExecutableFile(atPath: bin.path) {
            return planned
        }
        guard let asset = Pins.git[Pins.platformKey], let url = URL(string: asset.url) else {
            throw LauncherError("No git runtime for \(Pins.platformKey).")
        }
        progress("Downloading git \(Pins.gitVersion)…")
        log("install: downloading git \(Pins.gitVersion) from \(asset.url)")
        try FileManager.default.createDirectory(at: paths.runtimes, withIntermediateDirectories: true)
        let archive = paths.runtimes.appendingPathComponent("git-\(Pins.gitVersion).tar.gz")
        try Net.download(url, to: archive, sha256: asset.sha256, waits: false)
        let staging = paths.runtimes.appendingPathComponent(".git-\(Pins.gitVersion).partial")
        try? FileManager.default.removeItem(at: staging)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
        let untar = try Shell.run("/usr/bin/tar", ["-xzf", archive.path, "-C", staging.path], env: baseEnv)
        guard untar.code == 0 else { throw LauncherError("Could not unpack git: \(untar.stderr)") }
        try? FileManager.default.removeItem(at: archive)
        try? FileManager.default.removeItem(at: root)
        try FileManager.default.moveItem(at: staging, to: root)
        log("install: git ready: \(try planned.run(["--version"], cwd: nil))")
        return planned
    }

    private static let gitLock = NSLock()

    static func ensureBun(paths: LauncherPaths, baseEnv: [String: String], localBun: String?, progress: (String) -> Void) throws -> (URL, String) {
        var version = Pins.bunVersion
        var asset = Pins.bun[Pins.platformKey]
        if let requested = requestedBun(paths: paths) {
            version = requested.0
            asset = requested.1
        }

        if let localBun {
            let probe = try Shell.run(localBun, ["--version"], env: baseEnv)
            let localVersion = probe.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            guard probe.code == 0, !localVersion.isEmpty else { throw LauncherError("\(localBun) is not a working bun.") }
            let dir = paths.runtimes.appendingPathComponent("bun-\(localVersion)")
            let bin = dir.appendingPathComponent("bun")
            if !FileManager.default.isExecutableFile(atPath: bin.path) {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try FileManager.default.copyItem(at: URL(fileURLWithPath: localBun).resolvingSymlinksInPath(), to: bin)
                log("install: adopted local bun \(localVersion) from \(localBun)")
            }
            return (bin, localVersion)
        }

        bunLock.lock()
        defer { bunLock.unlock() }
        let dir = paths.runtimes.appendingPathComponent("bun-\(version)")
        let bin = dir.appendingPathComponent("bun")
        if FileManager.default.isExecutableFile(atPath: bin.path) {
            if let asset, let actual = bunMismatch(bin: bin, asset: asset) {
                log("install: \(bin.path) is not the pinned Bun \(version) build (sha256 \(actual), pinned \(asset.memberSha256 ?? "")); replacing it from \(asset.url)")
                progress("Downloading Bun \(version)…")
                do {
                    _ = try installBun(paths: paths, baseEnv: baseEnv, version: version, asset: asset)
                } catch {
                    if AppRelease.engaged(paths) { throw error }
                    log("install: could not replace Bun \(version) (\(error)); starting with the installed one")
                }
            }
            return (bin, version)
        }
        guard let asset else {
            throw LauncherError("No Bun \(version) for \(Pins.platformKey).")
        }
        progress("Downloading Bun \(version)…")
        return try installBun(paths: paths, baseEnv: baseEnv, version: version, asset: asset)
    }

    private static let bunLock = NSLock()

    private static let bunHashLock = NSLock()
    private static var bunHashes: [String: String] = [:]

    private static func noteBunHash(_ bin: URL, _ sha: String?) {
        bunHashLock.lock()
        defer { bunHashLock.unlock() }
        bunHashes[bin.path] = sha
    }

    private static func bunMismatch(bin: URL, asset: Pins.Asset) -> String? {
        guard let want = asset.memberSha256, !want.isEmpty else { return nil }
        bunHashLock.lock()
        let known = bunHashes[bin.path]
        bunHashLock.unlock()
        let actual: String
        if let known {
            actual = known
        } else {
            let started = Date()
            actual = (try? sha256File(bin)) ?? "unreadable"
            log("install: \(bin.path) sha256 \(actual) (\(Int(Date().timeIntervalSince(started) * 1000)) ms)")
            noteBunHash(bin, actual)
        }
        return actual.lowercased() == want.lowercased() ? nil : actual
    }

    static func prefetchBun(paths: LauncherPaths, baseEnv: [String: String], localBun: String?) {
        guard localBun == nil else { return }
        var version = Pins.bunVersion
        var pinned = Pins.bun[Pins.platformKey]
        if let requested = requestedBun(paths: paths) {
            version = requested.0
            pinned = requested.1
        }
        guard let asset = pinned else { return }
        let bin = paths.runtimes.appendingPathComponent("bun-\(version)/bun")
        if FileManager.default.isExecutableFile(atPath: bin.path) && asset.memberSha256 == nil { return }
        let ready = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            bunLock.lock()
            ready.signal()
            defer { bunLock.unlock() }
            if FileManager.default.isExecutableFile(atPath: bin.path) {
                guard let actual = bunMismatch(bin: bin, asset: asset) else { return }
                log("install: \(bin.path) is not the pinned Bun \(version) build (sha256 \(actual), pinned \(asset.memberSha256 ?? "")); replacing it")
            }
            do {
                _ = try installBun(paths: paths, baseEnv: baseEnv, version: version, asset: asset)
            } catch {
                log("install: early bun download failed (\(error)); trying again after the clone")
            }
        }
        ready.wait()
    }

    private static func installBun(
        paths: LauncherPaths, baseEnv: [String: String], version: String, asset: Pins.Asset
    ) throws -> (URL, String) {
        let dir = paths.runtimes.appendingPathComponent("bun-\(version)")
        let bin = dir.appendingPathComponent("bun")
        guard let url = URL(string: asset.url) else { throw LauncherError("Bad Bun URL \(asset.url).") }
        try FileManager.default.createDirectory(at: paths.runtimes, withIntermediateDirectories: true)
        if reuseAotBun(paths: paths, baseEnv: baseEnv, version: version, asset: asset, dir: dir, bin: bin) {
            return (bin, version)
        }
        log("install: downloading bun \(version) from \(asset.url)")
        let archive = paths.runtimes.appendingPathComponent("bun-\(version).zip")
        try Net.download(url, to: archive, sha256: asset.sha256, waits: false)
        let staging = paths.runtimes.appendingPathComponent(".bun-\(version).partial")
        try? FileManager.default.removeItem(at: staging)
        defer {
            try? FileManager.default.removeItem(at: staging)
            try? FileManager.default.removeItem(at: archive)
        }
        let unzip = try Shell.run("/usr/bin/ditto", ["-x", "-k", archive.path, staging.path], env: baseEnv)
        guard unzip.code == 0 else { throw LauncherError("Could not unpack bun: \(unzip.stderr)") }
        let member = staging.appendingPathComponent(asset.member ?? "bun")
        guard FileManager.default.fileExists(atPath: member.path) else {
            throw LauncherError("Bun's archive has no \(asset.member ?? "bun").")
        }
        var actual: String?
        if let want = asset.memberSha256 {
            let got = try sha256File(member)
            guard got.lowercased() == want.lowercased() else {
                throw LauncherError("Bun's archive \(asset.url) holds a \(asset.member ?? "bun") with sha256 \(got), not the pinned \(want).")
            }
            actual = got
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: member.path)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard rename(member.path, bin.path) == 0 else {
            throw LauncherError("Could not place Bun at \(bin.path): \(String(cString: strerror(errno)))")
        }
        noteBunHash(bin, actual)
        log("install: bun \(version) ready\(actual.map { " (sha256 \($0))" } ?? "")")
        return (bin, version)
    }

    private static func reuseAotBun(
        paths: LauncherPaths, baseEnv: [String: String], version: String, asset: Pins.Asset, dir: URL, bin: URL
    ) -> Bool {
        let fm = FileManager.default
        let url = asset.url
        guard !url.contains("baseline"), let at = url.range(of: "/runtimes/bun/") else { return false }
        let release = url[at.upperBound...].prefix { $0 != "/" }
        guard !release.isEmpty, url[at.upperBound...].contains("/") else { return false }
        let source = paths.runtimes.appendingPathComponent("bun-aot-\(release)")
        let from = source.appendingPathComponent("bun")
        guard fm.isExecutableFile(atPath: from.path), fm.fileExists(atPath: source.appendingPathComponent(".ok").path) else {
            return false
        }
        var actual: String?
        if let want = asset.memberSha256 {
            let got = (try? sha256File(from)) ?? "unreadable"
            guard got.lowercased() == want.lowercased() else {
                log("install: runtimes/bun-aot-\(release)/bun is not the pinned build (sha256 \(got), pinned \(want)); downloading")
                return false
            }
            actual = got
        }
        let tmp = dir.appendingPathComponent(".bun.reuse-\(getpid())")
        defer { try? fm.removeItem(at: tmp) }
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try? fm.removeItem(at: tmp)
            do { try fm.linkItem(at: from, to: tmp) } catch { try fm.copyItem(at: from, to: tmp) }
            try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tmp.path)
            let probe = try Shell.run(tmp.path, ["--version"], env: baseEnv)
            guard probe.code == 0, probe.stdout.trimmingCharacters(in: .whitespacesAndNewlines) == version else { return false }
            guard rename(tmp.path, bin.path) == 0 else { return false }
        } catch {
            return false
        }
        noteBunHash(bin, actual)
        log("install: bun \(version) taken from runtimes/bun-aot-\(release) (same archive)")
        return true
    }
    static func ensureEngine(paths: LauncherPaths, localBin: String?, progress: (String) -> Void) throws -> (bin: URL, version: String) {
        let fm = FileManager.default
        let host = paths.app.appendingPathComponent("packages/desktop-rune/host/main.tsx")
        guard fm.fileExists(atPath: host.path) else {
            throw LauncherError("This version of Stella has no Rune app (\(host.path) is missing).")
        }
        if let localBin {
            guard fm.isExecutableFile(atPath: localBin) else { throw LauncherError("\(localBin) is not an executable stella-engine.") }
            return (URL(fileURLWithPath: localBin), "local")
        }
        engineLock.lock()
        defer { engineLock.unlock() }
        return try installEngine(paths: paths, progress: progress)
    }

    private static let engineLock = NSLock()

    static func engineAvailable(paths: LauncherPaths) -> Bool {
        let host = paths.app.appendingPathComponent("packages/desktop-rune/host/main.tsx")
        guard FileManager.default.fileExists(atPath: host.path),
              let data = try? Data(contentsOf: paths.app.appendingPathComponent("packages/desktop/launcher.json")),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let engine = json["stellaEngine"] as? [String: Any],
              engine["version"] is String,
              let entry = (engine["assets"] as? [String: Any])?[Pins.platformKey] as? [String: Any]
        else { return false }
        return entry["url"] is String && entry["sha256"] is String
    }

    static func prefetchEngine(paths: LauncherPaths) {
        let ready = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            engineLock.lock()
            ready.signal()
            defer { engineLock.unlock() }
            do {
                _ = try installEngine(paths: paths, progress: { _ in })
            } catch {
                log("install: early stella-engine download failed (\(error)); trying again")
            }
        }
        ready.wait()
    }

    private static func installEngine(paths: LauncherPaths, progress: (String) -> Void) throws -> (bin: URL, version: String) {
        let manifest = paths.app.appendingPathComponent("packages/desktop/launcher.json")
        guard let data = try? Data(contentsOf: manifest),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let engine = json["stellaEngine"] as? [String: Any],
              let version = engine["version"] as? String,
              let entry = (engine["assets"] as? [String: Any])?[Pins.platformKey] as? [String: Any]
        else { throw LauncherError("This version of Stella has no Rune engine for \(Pins.platformKey).") }
        return try installEngineAsset(paths: paths, version: version, entry: entry, progress: progress)
    }

    static func prefetchEngineAsset(paths: LauncherPaths, version: String, entry: [String: Any]) {
        let ready = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            engineLock.lock()
            ready.signal()
            defer { engineLock.unlock() }
            do {
                _ = try installEngineAsset(paths: paths, version: version, entry: entry, progress: { _ in })
            } catch {
                log("install: early stella-engine download failed (\(error)); trying again")
            }
        }
        ready.wait()
    }

    private static func installEngineAsset(
        paths: LauncherPaths, version: String, entry: [String: Any], progress: (String) -> Void
    ) throws -> (bin: URL, version: String) {
        let fm = FileManager.default
        guard let rawURL = entry["url"] as? String, let url = URL(string: rawURL),
              let sha = (entry["sha256"] as? String)?.lowercased()
        else { throw LauncherError("This version of Stella has no Rune engine for \(Pins.platformKey).") }
        let appName = entry["app"] as? String
        guard sar_engine_version_ok(version) != 0, (entry["member"] as? String).map({ sar_member_ok($0) != 0 }) ?? true,
              appName.map({ sar_member_ok($0) != 0 && !$0.contains("/") }) ?? true
        else { throw LauncherError("stella-engine's version \(version) or archive member is not a plain name.") }
        let dir = paths.runtimes.appendingPathComponent("stella-engine-\(version)")
        let bin = appName.map { dir.appendingPathComponent("\($0)/Contents/MacOS/stella-engine") }
            ?? dir.appendingPathComponent("stella-engine")
        let mark = dir.appendingPathComponent(".sha256")
        if fm.isExecutableFile(atPath: bin.path), AppRelease.on || AppRelease.engaged(paths) {
            let had = try? String(contentsOf: mark, encoding: .utf8)
            let lines = had?.split(separator: "\n").map(String.init) ?? []
            var good = false
            if lines.count >= 2 && lines[0].lowercased() == sha {
                good = (try? sha256File(bin)) == lines[1].lowercased()
            } else if had == nil && !AppRelease.engaged(paths), let actual = try? sha256File(bin) {
                good = (try? Data("\(sha)\n\(actual)\n".utf8).write(to: mark, options: .atomic)) != nil
                if good { log("install: recorded stella-engine \(version) as installed (\(actual.prefix(12)))") }
            }
            if !good {
                log("install: stella-engine \(version) here is not the one \(sha.prefix(12)) pins (\(had == nil ? "no record of where it came from" : "it changed or came from elsewhere")); downloading it again")
                try? fm.removeItem(at: dir)
            }
        }
        if fm.isExecutableFile(atPath: bin.path) { return (bin, version) }
        progress("Getting things ready…")
        log("install: downloading stella-engine \(version) from \(rawURL)")
        try? fm.removeItem(at: dir)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let downloaded = paths.runtimes.appendingPathComponent(".stella-engine-\(version).download")
        try Net.download(url, to: downloaded, sha256: sha, waits: false)
        defer { try? fm.removeItem(at: downloaded) }
        let record = {
            let binSha = try sha256File(bin)
            try Data("\(sha)\n\(binSha)\n".utf8).write(to: mark, options: .atomic)
        }
        if let appName {
            let staging = paths.runtimes.appendingPathComponent(".stella-engine-\(version).partial")
            try? fm.removeItem(at: staging)
            defer { try? fm.removeItem(at: staging) }
            let unzip = try Shell.run("/usr/bin/ditto", ["-x", "-k", downloaded.path, staging.path], env: [:])
            guard unzip.code == 0 else { throw LauncherError("Could not unpack stella-engine: \(unzip.stderr)") }
            let app = staging.appendingPathComponent(appName)
            if !ElectronIdentity.unsignedOptIn {
                let verify = try Shell.run(
                    "/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=\(ElectronIdentity.requirement)", app.path], env: [:])
                guard verify.code == 0 else { throw LauncherError("stella-engine's signature check failed: \(verify.stderr)") }
            }
            let target = dir.appendingPathComponent(appName)
            try? fm.removeItem(at: target)
            try fm.moveItem(at: app, to: target)
            try record()
            log("install: stella-engine \(version) ready")
            return (bin, version)
        }
        try? fm.removeItem(at: bin)
        if let member = entry["member"] as? String {
            let staging = paths.runtimes.appendingPathComponent(".stella-engine-\(version).partial")
            try? fm.removeItem(at: staging)
            let unzip = try Shell.run("/usr/bin/ditto", ["-x", "-k", downloaded.path, staging.path], env: [:])
            guard unzip.code == 0 else { throw LauncherError("Could not unpack stella-engine: \(unzip.stderr)") }
            try fm.moveItem(at: staging.appendingPathComponent(member), to: bin)
            try? fm.removeItem(at: staging)
        } else {
            try fm.moveItem(at: downloaded, to: bin)
        }
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin.path)
        try record()
        log("install: stella-engine \(version) ready")
        return (bin, version)
    }

    private static func requestedBun(paths: LauncherPaths) -> (String, Pins.Asset)? {
        let manifest = paths.app.appendingPathComponent("packages/desktop/launcher.json")
        guard let data = try? Data(contentsOf: manifest),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let bun = json["bun"] as? [String: Any],
              let version = bun["version"] as? String,
              let assets = bun["assets"] as? [String: Any],
              let entry = assets[Pins.platformKey] as? [String: Any],
              let url = entry["url"] as? String,
              let sha = entry["sha256"] as? String
        else { return nil }
        return (version, Pins.Asset(url: url, sha256: sha, member: entry["member"] as? String,
                                    memberSha256: entry["memberSha256"] as? String))
    }

    enum Source {
        case upstream(backend: String)
        case explicit(String, ref: String?)
    }

    struct InstalledBundle {
        let commit: String
        let history: (ref: String, sha256: String)?
        let tree: String?
        let branch: String
    }

    enum BundleResult {
        case installed(InstalledBundle)
        case noBundleHere
    }

    static func hexDigest(_ value: String, _ lengths: [Int]) -> Bool {
        lengths.contains(value.count) && value.allSatisfy(\.isHexDigit)
    }

    static func installBundle(
        paths: LauncherPaths, manifest: String, expectedBranch: String, prefetchEngine: Bool, progress: (String) -> Void
    ) throws -> BundleResult {
        let fm = FileManager.default
        let started = Date()
        let data: Data
        if isURL(manifest) {
            guard let url = URL(string: manifest) else { throw LauncherError("Bad app bundle manifest URL \(manifest).") }
            var request = URLRequest(url: url)
            request.cachePolicy = .reloadIgnoringLocalCacheData
            data = try Net.fetchOK(request, what: "The app bundle manifest", announced: true)
        } else {
            guard let local = try? Data(contentsOf: URL(fileURLWithPath: manifest)) else {
                throw RetryableError(kind: .bundle, description: "Could not read the app bundle manifest \(manifest).")
            }
            data = local
        }
        let manifestURL = URL(string: manifest)
        let unreadable = { (why: String) in
            RetryableError(kind: .bundle, description: "The app bundle manifest \(manifest) \(why).", url: manifestURL)
        }
        guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw unreadable("is not a readable manifest")
        }
        guard var commit = json["commit"] as? String, hexDigest(commit, [40, 64]),
              let platforms = json["platforms"] as? [String: Any]
        else { throw unreadable("has no commit or platforms") }
        var signed: AppRelease.Statement? = nil
        let verdict = AppRelease.checkManifest(data, platform: Pins.platformKey,
                                               namespace: AppRelease.namespace(git: nil, paths: paths), branch: expectedBranch)
        if case let .invalid(why) = verdict {
            throw LauncherError("The app bundle manifest's release signature is refused: \(why)")
        }
        try AppRelease.admit(commit: commit, branch: expectedBranch, verdict: verdict, kind: AppRelease.bundleKind, apply: false,
                             git: nil, paths: paths)
        if case let .valid(statement) = verdict {
            signed = statement
            log("release: the app bundle manifest for \(statement.commit.prefix(12)) verifies (key \(statement.keyId), generation \(statement.generation))")
        }
        guard let entry = platforms[Pins.platformKey] else {
            if let signed {
                AppRelease.cloneRequires = signed.commit
                log("install: the verified app bundle manifest has no \(Pins.platformKey) bundle; cloning the app source, which must be signed and contain \(signed.commit.prefix(12))")
            } else {
                log("install: the app bundle manifest offers no \(Pins.platformKey) bundle")
            }
            return .noBundleHere
        }
        let platform = entry as? [String: Any]
        guard let file = ((platform?["url"] as? String).flatMap { $0.isEmpty ? nil : $0 })
                ?? ((platform?["file"] as? String).flatMap { $0.isEmpty ? nil : $0 }),
              var sha = (platform?["sha256"] as? String)?.lowercased(), hexDigest(sha, [64])
        else { throw unreadable("has no valid \(Pins.platformKey) entry") }
        if let signed {
            commit = signed.commit
            sha = signed.archiveSha256
        }
        let ref = resolve(manifest: manifest, ref: file)
        if prefetchEngine, var engine = platform?["engine"] as? [String: Any], engine["url"] is String {
            if let signed {
                if let signedEngine = signed.engine {
                    engine["version"] = signedEngine.version
                    engine["sha256"] = signedEngine.sha256
                    engine["member"] = signedEngine.member
                    prefetchEngineAsset(paths: paths, version: signedEngine.version, entry: engine)
                }
            } else if !AppRelease.on, let version = engine["version"] as? String, engine["sha256"] is String {
                prefetchEngineAsset(paths: paths, version: version, entry: engine)
            }
        }
        progress("Downloading Stella…")
        log("install: app bundle \(commit.prefix(12)) from \(ref)")
        try fm.createDirectory(at: paths.runtimes, withIntermediateDirectories: true)
        let name = "app-bundle-\(sha.prefix(16)).tar.gz"
        let archive = paths.runtimes.appendingPathComponent(name)
        for other in (try? fm.contentsOfDirectory(atPath: paths.runtimes.path)) ?? []
        where other.hasPrefix("app-bundle") && !other.hasPrefix(name) {
            try? fm.removeItem(at: paths.runtimes.appendingPathComponent(other))
        }
        if isURL(ref) {
            guard let url = URL(string: ref) else { throw unreadable("names a bad bundle URL") }
            try Net.download(url, to: archive, sha256: sha, waits: false)
        } else if !(fm.fileExists(atPath: archive.path) && (try? sha256File(archive)) == sha) {
            try? fm.removeItem(at: archive)
            guard fm.fileExists(atPath: ref) else {
                throw RetryableError(kind: .bundle, description: "The app bundle is not at \(ref).")
            }
            try fm.copyItem(at: URL(fileURLWithPath: ref), to: archive)
            let actual = try sha256File(archive)
            guard actual == sha else {
                try? fm.removeItem(at: archive)
                throw RetryableError(kind: .bundle, description: "Checksum mismatch for \(ref): expected \(sha), got \(actual).")
            }
        }
        let staging = paths.appStaging
        try? fm.removeItem(at: staging)
        do {
            try fm.createDirectory(at: staging, withIntermediateDirectories: true)
            let untar = try Shell.run("/usr/bin/tar", ["-xzf", archive.path, "-C", staging.path], env: [:])
            guard untar.code == 0 else { throw LauncherError("Could not unpack the app bundle: \(untar.stderr)") }
            try fm.createDirectory(at: paths.app.deletingLastPathComponent(), withIntermediateDirectories: true)
            try AppRelease.admit(commit: commit, branch: expectedBranch, verdict: verdict, kind: AppRelease.bundleKind,
                                 apply: true, git: nil, paths: paths)
            try fm.moveItem(at: staging, to: paths.app)
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
        try? fm.removeItem(at: archive)
        log("install: app bundle in place in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
        let history = json["history"] as? [String: Any]
        let historySha = signed.map { $0.historySha256.isEmpty ? nil : $0.historySha256 } ?? history?["sha256"] as? String
        let branch = signed?.branch ?? expectedBranch
        if let file = (history?["url"] as? String) ?? (history?["file"] as? String), let sha = historySha {
            return .installed(InstalledBundle(commit: commit, history: (resolve(manifest: manifest, ref: file), sha),
                                              tree: signed?.tree, branch: branch))
        }
        return .installed(InstalledBundle(commit: commit, history: nil, tree: signed?.tree, branch: branch))
    }

    static func isURL(_ value: String) -> Bool { value.hasPrefix("https://") || value.hasPrefix("http://") }

    private static func resolve(manifest: String, ref: String) -> String {
        if isURL(ref) || ref.hasPrefix("/") { return ref }
        guard let slash = manifest.lastIndex(of: "/") else { return ref }
        return "\(manifest[..<slash])/\(ref)"
    }

    static func cloneSource(paths: LauncherPaths, git: GitTool, source: Source, progress: (String) -> Void) throws {
        progress("Downloading Stella…")
        let staging = paths.appStaging
        try? FileManager.default.removeItem(at: staging)
        try FileManager.default.createDirectory(at: staging.deletingLastPathComponent(), withIntermediateDirectories: true)
        var args = ["clone", "--origin", Pins.upstreamRemoteName]
        var env: [String: String] = [:]
        let remote: String
        var followsUpstream = false
        switch source {
        case let .explicit(location, ref):
            remote = location
            if let ref { args += ["--branch", ref] }
        case let .upstream(backend):
            let access = try bootstrapAccess(backend: backend)
            remote = access.remote
            followsUpstream = true
            env = [
                "GIT_CONFIG_COUNT": "2",
                "GIT_CONFIG_KEY_0": "http.extraHeader",
                "GIT_CONFIG_VALUE_0": "Authorization: Bearer \(access.token)",
                "GIT_CONFIG_KEY_1": "protocol.version",
                "GIT_CONFIG_VALUE_1": "1",
            ]
        }
        log("install: cloning \(remote)")
        var taken: String? = nil
        if case let .explicit(_, ref) = source { taken = ref }
        if followsUpstream {
            let branch = try UpstreamChannel.withFallback { branch -> String in
                try? FileManager.default.removeItem(at: staging)
                try git.runNet(args + ["--branch", branch, remote, staging.path], cwd: paths.root, extraEnv: env, url: remote)
                return branch
            }
            if branch != Pins.upstreamBranch {
                let gd = ["--git-dir", staging.appendingPathComponent(".git").path]
                let remoteRef = "refs/remotes/\(Pins.upstreamRemoteName)"
                _ = try git.run(gd + ["update-ref", "\(remoteRef)/\(Pins.upstreamBranch)", "\(remoteRef)/\(branch)"],
                                cwd: paths.root)
                _ = try git.run(gd + ["branch", "-q", "-M", branch, Pins.upstreamBranch], cwd: paths.root)
            }
            taken = branch
        } else {
            try git.runNet(args + [remote, staging.path], cwd: paths.root, extraEnv: env, url: remote)
        }
        AppRelease.noteRemote(remote)
        do {
            let gitDir = staging.appendingPathComponent(".git")
            let head = try git.run(["--git-dir", gitDir.path, "rev-parse", "--verify", "HEAD^{commit}"], cwd: paths.root)
            let branch = taken ?? UpstreamChannel.followed
            if AppRelease.on {
                try AppRelease.fetchNotes(git: git, gitDir: gitDir, target: Pins.upstreamRemoteName, url: remote, env: env,
                                          cwd: paths.root)
            }
            if let required = AppRelease.cloneRequires {
                let verdict = try AppRelease.checkCommit(git: git, gitDir: gitDir, commit: head, branch: branch, paths: paths,
                                                         cwd: paths.root)
                switch verdict {
                case let .invalid(why):
                    throw LauncherError("The release note on \(head.prefix(12)) is refused: \(why)")
                case .absent:
                    throw LauncherError("The app release \(head.prefix(12)) has no valid post-quantum release signature, which the verified bundle manifest it falls back from needs.")
                case .valid:
                    if head != required,
                       (try? git.raw(["--git-dir", gitDir.path, "merge-base", "--is-ancestor", required, head], cwd: paths.root))?.code != 0 {
                        throw LauncherError("The app source \(head.prefix(12)) does not contain the verified bundle manifest's \(required.prefix(12)).")
                    }
                }
                try AppRelease.admit(commit: head, branch: branch, verdict: verdict, kind: AppRelease.sourceKind, apply: true,
                                     git: git, paths: paths)
            } else {
                try AppRelease.requireSource(git: git, gitDir: gitDir, commit: head, branch: branch, verifiedAlready: false,
                                             apply: true, paths: paths, cwd: paths.root)
            }
        }
        try FileManager.default.moveItem(at: staging, to: paths.app)
        log("install: source at \(try git.run(["rev-parse", "HEAD"], cwd: paths.app))")
    }

    static func bootstrapAccess(backend: String, setup: Bool = false) throws -> (remote: String, token: String, bundleManifest: String?, bundleBranch: String) {
        let trimmed = backend.hasSuffix("/") ? String(backend.dropLast()) : backend
        guard let url = URL(string: "\(trimmed)/api/app-source/bootstrap") else {
            throw LauncherError("Invalid backend URL \(backend).")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        log("install: POST \(url.absoluteString)")
        let data = try Net.fetchOK(request, what: "The app source bootstrap", announced: false)
        let badReply = { (message: String) -> Error in
            setup ? RetryableError(kind: .bundle, description: message, url: url) : LauncherError(message)
        }
        guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw badReply("The app source bootstrap returned an unexpected body.")
        }
        var invalidOffer = false
        let bundleManifest = { (envelope: Any?) -> String? in
            guard let offer = (envelope as? [String: Any])?["bundle"], !(offer is NSNull) else { return nil }
            guard let manifest = (offer as? [String: Any])?["manifest"] as? String, !manifest.isEmpty else {
                invalidOffer = true
                return nil
            }
            return manifest
        }
        let runeOffer = UpstreamChannel.followed == UpstreamChannel.rune
            ? (json["channels"] as? [String: Any])?[UpstreamChannel.rune] : nil
        let runeManifest = bundleManifest(runeOffer)
        let manifest = runeManifest ?? bundleManifest(json)
        if manifest == nil && invalidOffer && setup {
            throw badReply("The app source bootstrap returned an invalid bundle offer.")
        }
        let body = (json["upstream"] as? [String: Any]) ?? json
        guard let remote = body["remote"] as? String, !remote.isEmpty, let token = body["token"] as? String else {
            throw badReply("The app source bootstrap response has no remote and token.")
        }
        AppRelease.noteRemote(remote)
        return (remote, token, manifest, runeManifest != nil ? UpstreamChannel.rune : UpstreamChannel.legacy)
    }
}
