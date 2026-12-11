import CryptoKit
import Foundation

enum Prepare {
    /// With rune (the Rune engine starts instead) Electron's signed app is
    /// neither fetched nor needed, and the result's app is unused. `hydration`
    /// is hydration's run (its own thread, Stella already open from its app
    /// bundle): nothing to show, and nothing to return but the app folder.
    static func run(
        paths: LauncherPaths,
        runtimes: Runtimes,
        env: [String: String],
        rune: Bool,
        state: StateStore,
        hydration: URL? = nil,
        progress: (String) -> Void
    ) throws -> ElectronIdentity.Resolved {
        let app = paths.app
        // Hydration runs beside a Stella that is already up: what it owes is its own to settle.
        try packages(paths: paths, bunBin: runtimes.bunBin, env: env, rune: rune, state: state,
                     hydration: hydration, git: hydration == nil ? runtimes.git : nil, progress: progress)

        let head = try runtimes.git.run(["rev-parse", "HEAD"], cwd: app)
        let script = app.appendingPathComponent("packages/desktop/scripts/prepare-install.mjs")
        if state.current.preparedHead != head, FileManager.default.fileExists(atPath: script.path) {
            progress("Preparing Stella…")
            log("prepare: prepare-install.mjs for \(head.prefix(12))")
            let timeout = Options.seconds("STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS", 10 * 60)
            let result = try? Shell.run(runtimes.bunBin.path, [script.path],
                                        cwd: app, env: env, outputFile: paths.installLog, timeout: timeout)
            if let result, result.code == 0 {
                state.update(paths) { $0.preparedHead = head }
            } else {
                let detail = result.map { "exit \($0.code)" } ?? "timed out after \(Int(timeout))s"
                log("prepare: prepare-install.mjs incomplete (\(detail)):\n\(lastLines(result?.stderr ?? "", 10))")
            }
        }

        if rune || hydration != nil { return ElectronIdentity.Resolved(app: paths.app, pendingVersion: nil) }
        return try ElectronIdentity.ensure(paths: paths, env: env, progress: progress)
    }

    /// The packages for bun.lock (install-deps.mjs), unless the state says they are in. It needs
    /// no git, so hydration runs it beside its checkout.
    static func packages(
        paths: LauncherPaths,
        bunBin: URL,
        env: [String: String],
        rune: Bool,
        state: StateStore,
        hydration: URL? = nil,
        git: GitTool? = nil,
        progress: (String) -> Void
    ) throws {
        let app = paths.app
        let lockHash = try sha256File(app.appendingPathComponent("bun.lock"))
        let electronPackage = app.appendingPathComponent("node_modules/electron/package.json")
        let debt = git.map { DepsDebt.read(git: $0, app: app) }
        var head: String?
        if let debt, debt.owed {
            log("prepare: packages are owed (\(debt.why)); installing them before Stella starts")
            head = try? git?.run(["rev-parse", "HEAD"], cwd: app)
        }
        // Rune installs leave Electron out (install-deps.mjs), so only Electron's
        // own runs reinstall for a missing Electron package: switching back to it.
        guard state.current.bunLockHash != lockHash || (!rune && !FileManager.default.fileExists(atPath: electronPackage.path))
                || debt?.owed == true
        else { return }
        progress("Installing Stella's dependencies…")
        // install-deps.mjs (newer app sources) starts bun's cache from a
        // per-platform seed and runs prepare-install alongside; older
        // sources get a plain bun install.
        let installDeps = app.appendingPathComponent("packages/desktop/scripts/install-deps.mjs")
        let seeded = FileManager.default.fileExists(atPath: installDeps.path)
        log("prepare: \(seeded ? "install-deps.mjs" : "bun install --frozen-lockfile") (lock \(lockHash.prefix(12)))")
        let started = Date()
        var installEnv = env
        installEnv["STELLA_SKIP_BROWSER_HYDRATE"] = "1"
        installEnv["STELLA_SKIP_OFFICE_HYDRATE"] = "1"
        // baseEnvironment() strips the engine choice; install-deps.mjs
        // skips Electron and its bundle for Rune.
        if rune { installEnv["STELLA_LAUNCHER_ENGINE"] = "rune" }
        // Stella is already up: what install-deps holds back for its start
        // (Claude Code and Antigravity) can go now.
        if let hydration { installEnv["STELLA_APP_HYDRATION"] = hydration.path }
        // Hydration installs beside its git checkout: until .git is in place, the
        // scripts' git (prepare-install's HEAD) must not find a repository above it.
        if !FileManager.default.fileExists(atPath: app.appendingPathComponent(".git").path) {
            installEnv["GIT_CEILING_DIRECTORIES"] = app.deletingLastPathComponent().path
        }
        state.forgetDeps(paths)
        let logBefore = fileSize(paths.installLog)
        let result = try Shell.run(bunBin.path,
                                   seeded ? [installDeps.path] : ["install", "--frozen-lockfile"],
                                   cwd: app, env: installEnv, outputFile: paths.installLog,
                                   timeout: 30 * 60)
        guard result.code == 0 else {
            let message = "bun install failed (exit \(result.code)):\n\(lastLines(result.stderr, 20))"
            // The packages come from the network too: one the connection cut off is waited out
            // like a download. Read from this run's own output only; the log keeps earlier runs'.
            if Net.outputTransient(ownOutput(paths.installLog, since: logBefore)) {
                throw RetryableError(kind: .network, description: message)
            }
            throw LauncherError(message)
        }
        log("prepare: bun install finished in \(Int(Date().timeIntervalSince(started)))s")
        state.update(paths) { $0.bunLockHash = lockHash }
        // A full install at HEAD: what was owed is in. A failed one (above) keeps the record and
        // HEAD for the next start, Stella's settle, or Return.
        // One another writer overtook starts nothing on packages from before it: the next start installs again.
        if let debt, let git, debt.discharge(git: git, app: app, head: head) == .superseded {
            state.forgetDeps(paths)
            throw LauncherError("Stella's files changed while it was setting up. Start it again to finish.")
        }
    }

    private static func fileSize(_ url: URL) -> UInt64 {
        ((try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? NSNumber)?.uint64Value ?? 0
    }

    /// What was written to log after its first `since` bytes, at most its last 64 KB. A log trimmed
    /// meanwhile (shorter than before) gives nothing rather than another run's lines.
    private static func ownOutput(_ log: URL, since: UInt64) -> String {
        let size = fileSize(log)
        guard size > since, let handle = try? FileHandle(forReadingFrom: log) else { return "" }
        defer { try? handle.close() }
        let from = max(since, size > 65_536 ? size - 65_536 : 0)
        guard (try? handle.seek(toOffset: from)) != nil, let data = try? handle.readToEnd() else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    static func lastLines(_ text: String, _ count: Int) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false).suffix(count).joined(separator: "\n")
    }
}

/// `<checkout's own git dir>/stella-deps-repair.json` (app-source-service.ts DEPS_REPAIR_FILE; the
/// Kernel's rollback writes it too) says node_modules may not hold what HEAD's manifests ask for: an
/// apply arms it before it installs anything, and it stays until the move is kept on those packages
/// or a full install at HEAD succeeds. bun.lock need not move for that (a put-back to the same
/// version, an install cut short), so the lock hash the state remembers says nothing about it: while
/// the record is there, the launcher installs before Stella starts, and Stella's own settle never gets
/// the chance when a package its start needs is the one missing. Per worktree (--absolute-git-dir,
/// never the common dir): node_modules belongs to one checkout.
struct DepsDebt {
    static let fileName = "stella-deps-repair.json"
    static let claimPrefix = fileName + ".launcher-"

    let owed: Bool
    /// nil: where it is couldn't be told, so it is owed and never cleared here.
    let url: URL?
    /// Its bytes as read; nil when it couldn't be read.
    let record: Data?
    let why: String

    /// Anything but a record known to be absent counts as owed.
    static func read(git: GitTool, app: URL) -> DepsDebt {
        // Not a checkout yet (hydration places .git last): nothing an apply could owe.
        guard FileManager.default.fileExists(atPath: app.appendingPathComponent(".git").path) else {
            return DepsDebt(owed: false, url: nil, record: nil, why: "")
        }
        guard let dir = try? git.run(["rev-parse", "--absolute-git-dir"], cwd: app), dir.hasPrefix("/") else {
            return DepsDebt(owed: true, url: nil, record: nil, why: "its git dir can't be found")
        }
        let gitDir = URL(fileURLWithPath: dir)
        if !recoverClaims(gitDir) {
            // Still aside: owed, and nothing here may clear it.
            return DepsDebt(owed: true, url: nil, record: nil, why: "a record left aside can't be put back")
        }
        let url = gitDir.appendingPathComponent(fileName)
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch {
            if isMissing(error) { return DepsDebt(owed: false, url: url, record: nil, why: "") }
            return DepsDebt(owed: true, url: url, record: nil, why: "its record can't be read: \(error.localizedDescription)")
        }
        // Half a record is still a record: what it owes is the same install.
        let why = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["why"] as? String ?? ""
        return DepsDebt(owed: true, url: url, record: data, why: why.isEmpty ? "unknown" : why)
    }

    /// A record a launcher took aside to judge it (`discharge`) and stopped before it removed or put it
    /// back: owed until judged again, so it goes back first (never over a record at the path). False
    /// when one is still aside.
    private static func recoverClaims(_ gitDir: URL) -> Bool {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: gitDir.path) else { return true }
        var clear = true
        for name in names where name.hasPrefix(claimPrefix) {
            let claimed = gitDir.appendingPathComponent(name).path
            if putBack(claimed, to: gitDir.appendingPathComponent(fileName).path) {
                log("prepare: put back the packages owed record an earlier start left aside")
            } else {
                log("prepare: could not put \(claimed) back: \(String(cString: strerror(errno)))")
                clear = false
            }
        }
        return clear
    }

    /// Back at `path` unless a newer record is already there (then this one goes). link(2) never
    /// replaces; rename(2) is the fallback where links aren't made.
    private static func putBack(_ claimed: String, to path: String) -> Bool {
        if link(claimed, path) == 0 || errno == EEXIST {
            unlink(claimed)
            return true
        }
        return rename(claimed, path) == 0
    }

    enum Outcome { case clear, superseded }

    /// After an install at `head` that succeeded. `.clear`: the record went, or stays for Stella's
    /// settle (it couldn't be told what it holds now; the packages are in either way). `.superseded`:
    /// HEAD moved or the record was written again during the install, so what was installed is not
    /// what this HEAD owes now: nothing may start on it. The record is taken aside (an atomic rename)
    /// before it is judged, so a record written meanwhile either lands after that, at its own path, and
    /// stays, or is the one taken aside, read and put back. The put-back never replaces a record at the
    /// path: one there is newer still.
    func discharge(git: GitTool, app: URL, head: String?) -> Outcome {
        guard owed else { return .clear }
        guard let url, let record, let head else {
            log("prepare: installed, but the packages owed stay recorded for Stella (\(why))")
            return .clear
        }
        guard let now = try? git.run(["rev-parse", "HEAD"], cwd: app), !now.isEmpty else {
            log("prepare: HEAD can't be read after the install; the packages owed stay recorded")
            return .clear
        }
        guard now == head else {
            log("prepare: HEAD moved from \(head.prefix(12)) to \(now.prefix(12)) during the install")
            return .superseded
        }
        let claimed = url.path + ".launcher-\(getpid())"
        guard rename(url.path, claimed) == 0 else {
            if errno != ENOENT {
                log("prepare: could not take up \(url.path): \(String(cString: strerror(errno))); Stella installs again")
            }
            return .clear
        }
        let again = try? Data(contentsOf: URL(fileURLWithPath: claimed))
        if again == record {
            if unlink(claimed) != 0 { log("prepare: could not remove \(claimed): \(String(cString: strerror(errno)))") }
            log("prepare: the packages owed (\(why)) are in at \(head.prefix(12))")
            return .clear
        }
        if !DepsDebt.putBack(claimed, to: url.path) {
            log("prepare: could not put \(url.path) back: \(String(cString: strerror(errno)))")
        }
        guard again != nil else {
            log("prepare: the packages owed record can't be read again; it stays for Stella")
            return .clear
        }
        log("prepare: the packages owed were recorded again during the install")
        return .superseded
    }

    private static func isMissing(_ error: Error) -> Bool {
        let ns = error as NSError
        if ns.domain == NSCocoaErrorDomain, ns.code == NSFileReadNoSuchFileError || ns.code == NSFileNoSuchFileError { return true }
        if let posix = ns.userInfo[NSUnderlyingErrorKey] as? NSError, posix.domain == NSPOSIXErrorDomain, posix.code == Int(ENOENT) { return true }
        return ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOENT)
    }
}

/// macOS ties the Keychain item and privacy grants to the signature, so the
/// launcher never switches to an unsigned copy on its own.
enum ElectronIdentity {
    struct Resolved {
        let app: URL
        let pendingVersion: String?
    }

    struct DownloadFailure: Error, CustomStringConvertible {
        let version: String
        let underlying: String
        var description: String {
            "Stella couldn't download its signed app (Electron \(version)): \(underlying)"
        }
    }

    static let bundleId = "com.stella.app"
    static let appName = "Stella"
    static let microphoneUsage = "Stella uses your microphone for voice conversations and screen recordings."
    static let speechRecognitionUsage = "Stella turns your dictation into text on this Mac."
    static let plistPatch: KeyValuePairs<String, String> = [
        // Electron decides app.isPackaged from the executable name; launcher runs are source runs.
        "CFBundleExecutable": "Electron",
        "CFBundleName": appName,
        "CFBundleDisplayName": appName,
        "CFBundleIdentifier": bundleId,
        "NSMicrophoneUsageDescription": microphoneUsage,
        "NSSpeechRecognitionUsageDescription": speechRecognitionUsage,
    ]
    static var plistPatchDigest: String {
        let canonical = plistPatch.map { "\($0.key)=\($0.value)" }.joined(separator: "\n")
        return SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    static var signedBase: String {
        let override = ProcessInfo.processInfo.environment["STELLA_LAUNCHER_ELECTRON_IDENTITY_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return override.isEmpty ? "\(Deployment.releasesURL)/electron-identity" : override
    }
    static let requirement =
        "anchor apple generic and identifier \"com.stella.app\" and certificate leaf[subject.OU] = \"\(Deployment.appleTeamID)\""
    #if arch(arm64)
    static let arch = "arm64"
    #else
    static let arch = "x64"
    #endif

    static var unsignedOptIn: Bool {
        ProcessInfo.processInfo.environment["STELLA_LAUNCHER_UNSIGNED_ELECTRON"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) == "1"
    }

    private static let installLock = NSLock()

    static func signedMarker(_ version: String) -> String { "{\"electron\":\"\(version)\",\"signed\":true}" }

    static func installedVersion(app: URL) throws -> (version: String, source: URL) {
        let electronDir = app.appendingPathComponent("node_modules/electron").resolvingSymlinksInPath()
        let packageData = try Data(contentsOf: electronDir.appendingPathComponent("package.json"))
        guard let package = try JSONSerialization.jsonObject(with: packageData) as? [String: Any],
              let version = package["version"] as? String
        else { throw LauncherError("Could not read the installed Electron version.") }
        return (version, electronDir.appendingPathComponent("dist/Electron.app"))
    }

    static func ensure(paths: LauncherPaths, env: [String: String], progress: (String) -> Void) throws -> Resolved {
        let (version, source) = try installedVersion(app: paths.app)
        installLock.lock()
        defer { installLock.unlock() }
        if let ready = signedCopy(paths: paths, version: version) {
            return Resolved(app: ready, pendingVersion: nil)
        }
        let failure: String
        do {
            return Resolved(app: try downloadSigned(paths: paths, version: version, env: env, progress: progress),
                            pendingVersion: nil)
        } catch {
            failure = "\(error)"
            log("identity: signed Stella.app for Electron \(version) unavailable: \(failure)")
        }
        if unsignedOptIn {
            log("identity: STELLA_LAUNCHER_UNSIGNED_ELECTRON=1; using a local ad-hoc copy (macOS permissions and Keychain access won't carry over)")
            return Resolved(app: try buildAdHoc(paths: paths, version: version, source: source, env: env, progress: progress),
                            pendingVersion: nil)
        }
        if let (older, olderVersion) = newestSignedCopy(paths: paths) {
            log("identity: keeping the signed Stella.app for Electron \(olderVersion) until \(version) downloads")
            return Resolved(app: older, pendingVersion: version)
        }
        throw DownloadFailure(version: version, underlying: failure)
    }

    /// A first install downloads the signed Stella.app while its dependencies
    /// install. The version comes from the app's package.json, which pins
    /// Electron exactly; ensure() waits on installLock and then finds it.
    static func prefetch(paths: LauncherPaths, env: [String: String]) {
        if ProcessInfo.processInfo.environment["STELLA_LAUNCHER_ENGINE"] == "rune" { return }
        let manifest = paths.app.appendingPathComponent("package.json")
        guard let data = try? Data(contentsOf: manifest),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let deps = json["dependencies"] as? [String: Any],
              let version = deps["electron"] as? String,
              version.range(of: #"^\d+\.\d+\.\d+(-[\w.]+)?$"#, options: .regularExpression) != nil
        else { return }
        if signedCopy(paths: paths, version: version) != nil { return }
        let ready = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            installLock.lock()
            ready.signal()
            defer { installLock.unlock() }
            if signedCopy(paths: paths, version: version) != nil { return }
            do {
                _ = try downloadSigned(paths: paths, version: version, env: env, progress: { _ in })
            } catch {
                log("identity: early download for Electron \(version) failed: \(error)")
            }
        }
        // Hold the lock before returning, so ensure() can't start its own.
        ready.wait()
    }

    static func retryDownload(paths: LauncherPaths, version: String, env: [String: String]) -> Bool {
        installLock.lock()
        defer { installLock.unlock() }
        if signedCopy(paths: paths, version: version) != nil { return true }
        do {
            _ = try downloadSigned(paths: paths, version: version, env: env, progress: { _ in })
            return true
        } catch {
            log("identity: retry for Electron \(version) failed: \(error)")
            return false
        }
    }

    private static func signedCopy(paths: LauncherPaths, version: String) -> URL? {
        let dir = paths.bundles.appendingPathComponent("electron-\(version)")
        let target = dir.appendingPathComponent("Stella.app")
        let marker = try? String(contentsOf: dir.appendingPathComponent("identity.json"), encoding: .utf8)
        guard marker == signedMarker(version),
              FileManager.default.fileExists(atPath: target.appendingPathComponent("Contents/MacOS/Electron").path)
        else { return nil }
        return target
    }

    private static func newestSignedCopy(paths: LauncherPaths) -> (URL, String)? {
        let entries = (try? FileManager.default.contentsOfDirectory(atPath: paths.bundles.path)) ?? []
        let versions = entries.compactMap { name -> String? in
            name.hasPrefix("electron-") ? String(name.dropFirst("electron-".count)) : nil
        }
        let sorted = versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
        for version in sorted {
            if let app = signedCopy(paths: paths, version: version) { return (app, version) }
        }
        return nil
    }

    private static func downloadSigned(
        paths: LauncherPaths, version: String, env: [String: String], progress: (String) -> Void
    ) throws -> URL {
        let dir = paths.bundles.appendingPathComponent("electron-\(version)")
        let target = dir.appendingPathComponent("Stella.app")
        let marker = dir.appendingPathComponent("identity.json")
        try installSigned(version: version, dir: dir, target: target, env: env, progress: progress)
        try signedMarker(version).write(to: marker, atomically: true, encoding: .utf8)
        log("identity: \(target.path) ready (Developer ID)")
        return target
    }

    private static func buildAdHoc(
        paths: LauncherPaths, version: String, source: URL, env: [String: String], progress: (String) -> Void
    ) throws -> URL {
        let app = paths.app
        guard FileManager.default.fileExists(atPath: source.appendingPathComponent("Contents/MacOS/Electron").path) else {
            throw LauncherError("Electron \(version) is not installed (missing \(source.path)).")
        }
        let icon = app.appendingPathComponent("packages/desktop/build/icon.icns")
        let iconHash = (try? sha256File(icon)) ?? "none"
        let dir = paths.bundles.appendingPathComponent("electron-\(version)")
        let target = dir.appendingPathComponent("Stella.app")
        let marker = dir.appendingPathComponent("identity.json")
        let expected = "{\"electron\":\"\(version)\",\"icon\":\"\(iconHash)\",\"plist\":\"\(plistPatchDigest)\"}"
        if FileManager.default.fileExists(atPath: target.path),
           (try? String(contentsOf: marker, encoding: .utf8)) == expected {
            return target
        }

        progress("Setting up Stella.app…")
        log("identity: building \(target.path) from Electron \(version) (ad-hoc)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let staging = dir.appendingPathComponent("Stella.app.partial")
        try? FileManager.default.removeItem(at: staging)
        let copy = try Shell.run("/usr/bin/ditto", [source.path, staging.path], env: env)
        guard copy.code == 0 else { throw LauncherError("Could not copy Electron.app: \(copy.stderr)") }

        let plistURL = staging.appendingPathComponent("Contents/Info.plist")
        let plistData = try Data(contentsOf: plistURL)
        var format = PropertyListSerialization.PropertyListFormat.xml
        guard var plist = try PropertyListSerialization.propertyList(
            from: plistData, options: [], format: &format) as? [String: Any]
        else { throw LauncherError("Electron's Info.plist is unreadable.") }
        for (key, value) in plistPatch {
            plist[key] = value
        }
        let patched = try PropertyListSerialization.data(fromPropertyList: plist, format: format, options: 0)
        try patched.write(to: plistURL)

        if FileManager.default.fileExists(atPath: icon.path) {
            let targetIcon = staging.appendingPathComponent("Contents/Resources/electron.icns")
            try? FileManager.default.removeItem(at: targetIcon)
            try FileManager.default.copyItem(at: icon, to: targetIcon)
        }

        let sign = try Shell.run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", staging.path], env: env)
        guard sign.code == 0 else { throw LauncherError("codesign failed: \(sign.stderr)") }

        try? FileManager.default.removeItem(at: target)
        try FileManager.default.moveItem(at: staging, to: target)
        try expected.write(to: marker, atomically: true, encoding: .utf8)
        log("identity: \(target.path) ready (ad-hoc)")
        return target
    }

    /// The current build's checksum and its zip. A build lives under its own checksum, so the two
    /// always match; versions published before that have only the first build's pair.
    private static func signedBuild(version: String, name: String) throws -> (sha: String, zip: URL) {
        let base = "\(signedBase)/\(version)"
        let current = "Stella-darwin-\(arch).current.sha256"
        guard let pointerURL = URL(string: "\(base)/\(current)"),
              let legacySumURL = URL(string: "\(base)/\(name).sha256"),
              let legacyZipURL = URL(string: "\(base)/\(name)")
        else { throw LauncherError("Bad signed bundle URL.") }
        let checksum = { (data: Data) -> String? in
            let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return text.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil ? text : nil
        }
        var pointer = URLRequest(url: pointerURL)
        pointer.cachePolicy = .reloadIgnoringLocalCacheData
        let (pointerData, pointerResponse) = try Net.fetch(pointer)
        if pointerResponse.statusCode == 200 {
            guard let sha = checksum(pointerData), let zip = URL(string: "\(base)/\(sha)/\(name)")
            else { throw LauncherError("\(current) isn't a checksum.") }
            return (sha, zip)
        }
        guard pointerResponse.statusCode == 404 else {
            throw LauncherError("HTTP \(pointerResponse.statusCode) for \(current)")
        }
        let (sumData, sumResponse) = try Net.fetch(URLRequest(url: legacySumURL))
        guard sumResponse.statusCode == 200 else { throw LauncherError("HTTP \(sumResponse.statusCode) for \(name).sha256") }
        guard let sha = checksum(sumData) else { throw LauncherError("\(name).sha256 isn't a checksum.") }
        return (sha, legacyZipURL)
    }

    private static func installSigned(
        version: String, dir: URL, target: URL, env: [String: String], progress: (String) -> Void
    ) throws {
        let name = "Stella-darwin-\(arch).zip"
        let (sha, zipURL) = try signedBuild(version: version, name: name)
        progress("Setting up Stella.app…")
        log("identity: downloading signed Stella.app for Electron \(version)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let zip = dir.appendingPathComponent(name)
        try Net.download(zipURL, to: zip, sha256: sha)
        defer { try? FileManager.default.removeItem(at: zip) }
        let unpacked = dir.appendingPathComponent("signed.partial")
        try? FileManager.default.removeItem(at: unpacked)
        let unzip = try Shell.run("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path], env: env)
        guard unzip.code == 0 else { throw LauncherError("Could not unpack \(name): \(unzip.stderr)") }
        defer { try? FileManager.default.removeItem(at: unpacked) }
        let app = unpacked.appendingPathComponent("Stella.app")
        let verify = try Shell.run(
            "/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=\(requirement)", app.path], env: env)
        guard verify.code == 0 else { throw LauncherError("Signature check failed: \(verify.stderr)") }
        try? FileManager.default.removeItem(at: target)
        try FileManager.default.moveItem(at: app, to: target)
    }
}
