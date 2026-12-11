import AppKit
import Darwin
import Foundation
import LauncherUI

/// An unattended restart (an update, a change from another computer, going back) that Stella asked to keep in the
/// background (`exiting {"quiet": …}`). Every start until one is ready gets STELLA_LAUNCH_QUIET, a launcher it hands over
/// to gets `environment`, and this launcher neither activates nor orders its window in front meanwhile: no progress,
/// and a failure or outside change goes behind the app in front until someone opens Stella.
enum QuietRestart {
    static let environment = "STELLA_LAUNCHER_QUIET"
    static let kinds = ["behind", "minimized", "hidden"]
    private static let lock = NSLock()
    private static var value: String?
    private static var unshown = false

    /// Anything else non-empty Stella sends is still a background restart.
    static func kind(_ raw: Any?) -> String? {
        guard let text = raw as? String, !text.isEmpty else { return nil }
        return kinds.contains(text) ? text : "behind"
    }

    static var current: String? {
        lock.lock(); defer { lock.unlock() }
        return value
    }

    static func set(_ kind: String, why: String) {
        lock.lock(); value = kind; unshown = false; lock.unlock()
        log("launcher: \(why); it stays in the background (\(kind)) until Stella is ready")
    }

    static func end(_ why: String) {
        lock.lock()
        let was = value
        value = nil
        lock.unlock()
        if let was { log("launcher: quiet restart (\(was)) over: \(why)") }
    }

    /// True (logged once a restart) while a quiet restart keeps the launcher's window back for `what`.
    static func keepsWindow(_ what: String) -> Bool {
        lock.lock()
        let quiet = value
        let first = quiet != nil && !unshown
        if first { unshown = true }
        lock.unlock()
        if let quiet, first { log("ui: quiet restart (\(quiet)): the window doesn't come forward for \(what)") }
        return quiet != nil
    }
}

struct Options {
    var selfTest = false
    var startNow = false
    var showWindow = false
    var recovery = false
    var holdWindow: URL?
    var source: String?
    var sourceRef: String?
    var backend: String? = ProcessInfo.processInfo.environment["STELLA_LAUNCHER_BACKEND_URL"]
        .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    var hold: TimeInterval = 0
    var recoveryChoice: RecoveryChoice?
    var captureDir: URL?
    var localBun: String?
    var engine: String? = Options.nonEmpty("STELLA_LAUNCHER_ENGINE")
    var engineBin: String? = Options.nonEmpty("STELLA_LAUNCHER_ENGINE_BIN")
    var readyTimeout: TimeInterval = Options.seconds("STELLA_LAUNCHER_READY_TIMEOUT_SECONDS", 90)
    var stableSeconds: TimeInterval = Options.seconds("STELLA_LAUNCHER_STABLE_SECONDS", 60)

    static func nonEmpty(_ name: String) -> String? {
        guard let value = ProcessInfo.processInfo.environment[name], !value.isEmpty else { return nil }
        return value
    }

    static func seconds(_ name: String, _ fallback: TimeInterval) -> TimeInterval {
        guard let raw = ProcessInfo.processInfo.environment[name], let value = TimeInterval(raw), value > 0 else {
            return fallback
        }
        return value
    }
}

enum RecoveryChoice: String {
    case returnToKnownGood = "return"
    case repair
    case reinstall
    case retry
    case quit
}

final class Launcher {
    static let relaunchExitCode: Int32 = 75
    static let instance = "\(getpid())-\(Int64(Date().timeIntervalSince1970 * 1000))"
    static let knownGoodRef = "refs/stella/known-good"
    static let returnedFromRef = "refs/stella/returned-from"

    private let options: Options
    private var paths: LauncherPaths
    let ui: LauncherWindow
    private let commands = EventQueue<LauncherCommand>()
    private let hold = HoldWindow()
    private let updater: LauncherUpdater
    private var lastHold: [String: Any]?
    private var handedOverStart = false
    private var restartHold: [String: Any]?
    private var relaunchQuiet: String?
    private let state: StateStore
    private let toolsLock = NSLock()
    private var _git: GitTool?
    private var git: GitTool? {
        get { toolsLock.lock(); defer { toolsLock.unlock() }; return _git }
        set { toolsLock.lock(); _git = newValue; toolsLock.unlock() }
    }
    private var _signer: TreeSigner?
    private var signer: TreeSigner? {
        get { toolsLock.lock(); defer { toolsLock.unlock() }; return _signer }
        set { toolsLock.lock(); _signer = newValue; toolsLock.unlock() }
    }
    private var _runtimes: Runtimes?
    private var runtimes: Runtimes? {
        get { toolsLock.lock(); defer { toolsLock.unlock() }; return _runtimes }
        set { toolsLock.lock(); _runtimes = newValue; toolsLock.unlock() }
    }
    private var bun: (bin: URL, version: String)?
    private var bundleStage = false
    private let hydrationLock = NSLock()
    private var hydrating = false
    private var hydrationFinished = false
    private var hydrationStepName = "pending"
    private var hydrationWait: RetryKind?
    private var hydrationAbandon = false
    private var hydrationSigned = false
    private var knownGoodOwed: String?
    private let setupLock = NSLock()
    private var setupStopped = false
    private var engine: (bin: URL, version: String)?
    private var setupStartup: SetupStartup?
    private var setupPublishedBundle = false
    private var recoveryCount = 0
    private var repairUsed = false
    private var repaired = false
    private var identityRetry: String?
    private var earlyCrashes = SkEarlyCrashes()
    private var outsideChanges: OutsideChanges?
    private(set) var current: ElectronProcess?
    private lazy var setup = SetupReport(paths: paths, selfHosted: { [weak self] in
        guard let self else { return false }
        return self.paths.server != nil && self.options.backend == nil
    })
    private let finishLock = NSLock()
    private var finishingSetup = false
    private var reopenedDuringSetup = false

    init(options: Options, paths: LauncherPaths) {
        self.options = options
        if let source = options.source { AppRelease.noteRemote(source) }
        var paths = paths
        if options.backend == nil { paths.server = ServerConfig.load(paths.serverFile) }
        self.paths = paths
        ui = LauncherWindow(logs: paths.logs, captureDir: options.captureDir)
        state = StateStore(LauncherState.load(paths))
        updater = LauncherUpdater(paths: paths, selfTest: options.selfTest)
        updater.standBy = { [ui] in ui.update(show: .hide) { _ in } }
        UpstreamChannel.runeHere = { [weak self] in self?.followsRune ?? true }
        UpstreamChannel.backend = { [weak self] in self?.backend ?? Pins.defaultBackendURL }
    }

    func run() -> Int32 {
        log("launcher: start root=\(paths.root.path) server=\(paths.server?.origin ?? "default") version=\(LauncherUpdater.ownVersion) selfTest=\(options.selfTest) start=\(options.startNow) pid=\(getpid())")
        if let file = options.holdWindow {
            if let data = try? Data(contentsOf: file),
               let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let held = UpdateHold(message) {
                hold.show(held, giveUpAfter: 30)
            }
            try? FileManager.default.removeItem(at: file)
        }
        ui.onCommand = { [commands] in
            QuietRestart.end("a choice in the window")
            commands.post($0)
        }
        ui.onShutdown = { [weak self] in self?.current?.events.post(.timer("shutdown")) }
        ui.onStopWaiting = { [weak self] in self?.stopSetupWait() }
        updater.start()
        setup.noteAbandoned()
        let facts = installFacts()
        let autoStart = !options.recovery
        let firstInstall = !FileManager.default.fileExists(atPath: paths.app.path)
        let show: LauncherWindow.Show = !autoStart || (options.startNow && options.showWindow) || firstInstall || options.selfTest ? .front : .keep
        ui.update(show: show) {
            $0.phase = autoStart ? .starting : .idle
            if firstInstall { $0.status = "Downloading Stella…" }
            $0.version = facts.version
            $0.hasKnownGood = facts.hasKnownGood
        }
        if autoStart { commands.post(.start) }
        if options.selfTest { ui.capture("home.png", after: 1) }
        log("launcher: \(autoStart ? "starting Stella" : "recovery window: waiting for a choice")")

        var closeCode: Int32 = 0
        var firstStart = autoStart && !options.startNow
        while let command = commands.next(until: nil) {
            switch command {
            case .close:
                giveUpTrial("its window was closed before Stella was ready")
                if setup.active(.install) { setup.end(.install, "abandoned") }
                setup.flush()
                return closeCode
            case .start:
                if firstStart || !options.startNow || recoveryCount > 0 {
                    updateBeforeStart(quiet: firstStart)
                } else {
                    handedOverStart = true
                }
            case .repair:
                ui.capture("repairing.png", after: 1.5)
                if let failure = repair() {
                    closeCode = 1
                    recover(reason: failure.reason, output: failure.output, kind: .start, title: failure.title)
                    firstStart = false
                    continue
                }
            case .returnToKnownGood:
                do { try returnToKnownGood(automatic: false) } catch { log("recovery: return failed: \(error)") }
            case .acceptOutsideChanges:
                do { try acceptOutsideChanges() } catch { log("outside: accepting failed: \(error)") }
            case .reinstall:
                do { try reinstall() } catch { log("recovery: reinstall failed: \(error)") }
            }
            guard var failure = launch() else {
                giveUpTrial("Stella quit before it was ready")
                if finishSetupBeforeExit() {
                    firstStart = true
                    commands.post(.start)
                    continue
                }
                log("launcher: Stella quit; exiting")
                if setup.active(.install) { setup.end(.install, "abandoned") }
                setup.flush()
                return 0
            }
            giveUpTrial(failure.reason)
            var quit = false
            while failure.kind == .start, pullForwardAfterFailure() {
                sk_early_crashes_reset(&earlyCrashes)
                guard let next = launch() else {
                    quit = true
                    break
                }
                failure = next
            }
            if quit {
                if finishSetupBeforeExit() {
                    firstStart = true
                    commands.post(.start)
                    continue
                }
                log("launcher: Stella quit; exiting")
                if setup.active(.install) { setup.end(.install, "abandoned") }
                setup.flush()
                return 0
            }
            if failure.kind == .outsideChanges, let changes = outsideChanges {
                closeCode = options.selfTest ? 1 : 0
                showOutsideChanges(changes)
                continue
            }
            closeCode = 1
            if setup.active(.install) {
                setup.end(.install, "failed", failure: failure.reason + " " + (failure.output.last ?? ""), startup: setupStartup)
                setup.flushLater()
            }
            recover(reason: failure.reason, output: failure.output, kind: failure.kind,
                    title: repaired && failure.kind == .start ? "Stella still couldn’t start" : "")
            firstStart = false
        }
        return 1
    }

    private func giveUpTrial(_ why: String) {
        guard LauncherTrial.pending else { return }
        log("launcher: on trial, \(why); leaving Stella to the installed launcher")
        setup.flush()
        exit(3)
    }

    func opened(links: [String]) {
        let links = links.filter(OpenLinks.valid)
        guard !links.isEmpty else { return }
        log("launcher: opened with \(links.count) stella:// link(s)")
        var waiting = false
        for link in links where !updater.forwardLink(link) {
            OpenLinks.add(link)
            waiting = true
        }
        if waiting { linkWaiting() }
    }

    func linkWaiting() {
        QuietRestart.end("Stella was opened with a link")
        guard let process = current else { return }
        process.events.post(.timer("focus"))
        if let app = NSRunningApplication(processIdentifier: process.pid) {
            DispatchQueue.main.async { _ = app.activate(options: [.activateAllWindows]) }
        }
    }

    func reopened() {
        if updater.forwardReopen() {
            log("launcher: reopened while a launcher is on trial; passing it on")
            return
        }
        finishLock.lock()
        if finishingSetup {
            reopenedDuringSetup = true
            finishLock.unlock()
            log("launcher: Stella was opened again while its setup finishes")
            return
        }
        finishLock.unlock()
        QuietRestart.end("Stella was opened")
        let process = current
        ui.reopen {
            guard !NSEvent.modifierFlags.contains(.option),
                  let process, let app = NSRunningApplication(processIdentifier: process.pid) else { return false }
            log("launcher: reopened while Stella runs; bringing Stella forward")
            process.events.post(.timer("focus"))
            return app.activate(options: [.activateAllWindows])
        }
    }

    private func updateBeforeStart(quiet: Bool = false) {
        if quiet {
            switch updater.waitForFirstCheck(timeout: 1.5, progress: { _, _, _ in }) {
            case let .staged(version):
                ui.update(show: .reveal) {
                    $0.phase = .starting
                    $0.status = "Starting the updated Stella…"
                    $0.progress = 0.95
                    $0.progressTo = 1
                }
                if updater.handOver(to: version, hold: nil, showWindow: true) {
                    log("launcher: exit 0 (handed over to \(version) at start)")
                    exit(0)
                }
                log("launcher: handing over to \(version) failed; starting the current version")
            case .timedOut:
                log("launcher: the update check is still running; starting the current version")
            case .off, .current, .failed:
                break
            }
            return
        }
        let progress: (String, Double, Double) -> Void = { [ui] status, from, to in
            ui.update(show: .reveal) {
                $0.phase = .starting
                $0.status = status
                $0.progress = from
                $0.progressTo = to
            }
        }
        var outcome = updater.waitForFirstCheck(timeout: 0.5, progress: progress)
        if case .timedOut = outcome {
            progress("Checking for updates…", 0, 0.05)
            outcome = updater.waitForFirstCheck(timeout: 120, progress: progress)
        }
        switch outcome {
        case .off, .current:
            return
        case let .staged(version):
            progress("Starting the updated Stella…", 0.95, 1)
            if updater.handOver(to: version, hold: nil, showWindow: true) {
                log("launcher: exit 0 (handed over to \(version) at Start)")
                exit(0)
            }
            fallBack("Update failed. Starting the current version…")
        case .failed:
            fallBack("Couldn't update. Starting the current version…")
        case .timedOut:
            fallBack("Update is slow. Starting the current version…")
        }
    }

    private func fallBack(_ message: String) {
        log("launcher: \(message)")
        ui.update(show: .reveal) {
            $0.phase = .starting
            $0.status = message
            $0.progress = 0
            $0.progressTo = 0.05
        }
        Thread.sleep(forTimeInterval: 2.5)
    }

    enum FailureKind {
        case start
        case download
        case setupDownload
        case outsideChanges
    }

    private struct OutsideChangesFound: Error {
        let changes: OutsideChanges
    }

    private func updateBeforeRestart(handedOver: Bool, hold: [String: Any]?) {
        if handedOver {
            if case .timedOut = updater.waitForFirstCheck(timeout: 1.5, progress: { _, _, _ in }) {
                log("launcher: the update check is still running; starting the current version")
            }
        }
        let minimum = launcherMinimum()
        if minimum > LauncherUpdater.ownVersion, (updater.stagedOnDisk ?? 0) < minimum {
            if updater.updatesOn {
                log("update: this version of Stella needs launcher \(minimum) or newer (this is \(LauncherUpdater.ownVersion)); checking now")
                _ = updater.checkNow(timeout: 120) { [ui] status, from, to in
                    ui.update(show: .reveal) {
                        $0.phase = .starting
                        $0.status = status
                        $0.progress = from
                        $0.progressTo = to
                    }
                }
            }
            if (updater.stagedOnDisk ?? 0) < minimum {
                log("update: no launcher \(minimum) or newer is available; starting Stella with \(LauncherUpdater.ownVersion)")
            }
        }
        guard let version = updater.stagedOnDisk else { return }
        if updater.handOver(to: version, hold: hold) {
            log("launcher: exit 0 (handed over to \(version))")
            exit(0)
        }
        log("launcher: handing over to \(version) failed; starting the current version")
    }

    private func launcherMinimum() -> Int {
        let manifest = paths.app.appendingPathComponent("packages/desktop/launcher.json")
        guard let data = try? Data(contentsOf: manifest),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let minimum = (json["minimumLauncher"] as? NSNumber)?.intValue, minimum > 0
        else { return 0 }
        return minimum
    }

    private func launch() -> (reason: String, output: [String], kind: FailureKind)? {
        var restart = handedOverStart
        var restartedAfterTimeout = false
        while true {
            ui.update {
                $0.phase = .starting
                $0.status = "Starting Stella…"
                $0.progress = 0
                $0.progressTo = 0.05
            }
            if restart {
                updateBeforeRestart(handedOver: handedOverStart, hold: restartHold)
                handedOverStart = false
                restartHold = nil
            }
            restart = true
            setupStartup = nil
            do {
                let electronApp = try prepareWaitingOut()
                if let version = electronApp.pendingVersion { retryIdentityInBackground(version) }
                ui.update {
                    $0.status = "Starting Stella…"
                    $0.progress = 0.94
                    $0.progressTo = 1
                }
                let ended = supervise(electronApp: electronApp.app)
                let endedBy = setupStartup?.termination
                if setupStartup?.ready == true { restartedAfterTimeout = false }
                if case .relaunch = ended {} else { giveUpTrial("Stella stopped before it was ready") }
                switch ended {
                case .quit:
                    return nil
                case let .quitBeforeReady(output):
                    log("launcher: Stella quit before it finished starting.")
                    guard recoverStartFailure() || pullForwardAfterFailure() else {
                        if setup.active(.install) {
                            setup.end(.install, "failed", failure: "Stella quit before it finished starting.", startup: setupStartup)
                        }
                        return ("Stella quit before it finished starting.", output, .start)
                    }
                    sk_early_crashes_reset(&earlyCrashes)
                case .relaunch:
                    log("launcher: relaunch requested")
                    if let quiet = relaunchQuiet {
                        QuietRestart.set(quiet, why: "Stella restarts by itself")
                        // Its window stays where it is, behind the app in front: no hold over it.
                        restartHold = nil
                    } else {
                        QuietRestart.end("Stella restarts as asked")
                        restartHold = lastHold
                    }
                case let .crashed(sinceReady, detail, output):
                    let tree = sinceReady < options.stableSeconds
                        ? ((try? git?.run(["rev-parse", "HEAD^{tree}"], cwd: paths.app)) ?? nil) : nil
                    let inARow = sk_early_crash(&earlyCrashes, tree ?? "", engine?.version, sinceReady, options.stableSeconds)
                    log("launcher: Stella crashed \(Int(sinceReady))s after ready (\(detail)); early crashes in a row \(inARow)")
                    if inARow >= SK_EARLY_CRASHES_TO_RECOVER {
                        sk_early_crashes_reset(&earlyCrashes)
                        if recoverStartFailure() { continue }
                        return ("Stella crashed twice shortly after starting (\(detail)).", output, .start)
                    }
                case let .failed(reason, output):
                    if !restartedAfterTimeout && endedBy == "timeout" {
                        log("launcher: \(reason) Starting the same version once more before going back")
                        restartedAfterTimeout = true
                        continue
                    }
                    if recoverStartFailure() {
                        log("launcher: \(reason)")
                        continue
                    }
                    return (reason, output, .start)
                }
            } catch let found as OutsideChangesFound {
                outsideChanges = found.changes
                return ("", [], .outsideChanges)
            } catch is SetupStopped {
                log("launcher: setup stopped while it waited; the next start carries on from what it has")
                return nil
            } catch let gaveUp as SetupGaveUp {
                let reason = gaveUp.error.kind == .network
                    ? "Check your connection, then try again. Stella keeps what it already downloaded."
                    : "The download is missing or didn’t pass its check. Try again to get a fresh copy."
                return (reason, ["\(gaveUp.error)"], .setupDownload)
            } catch let failure as ElectronIdentity.DownloadFailure {
                return ("Stella needs its signed app to keep your Mac's permissions. Check your connection and try again.",
                        ["\(failure)"], .download)
            } catch {
                let lines = "\(error)".split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
                return (lines.first ?? "\(error)", Array(lines.dropFirst().suffix(40)), .start)
            }
        }
    }

    private struct SetupStopped: Error {}
    private struct SetupGaveUp: Error { let error: RetryableError }

    static func waitText(_ kind: RetryKind) -> String {
        kind == .network ? "Waiting for your connection…" : "Retrying Stella’s download…"
    }

    private func prepareWaitingOut() throws -> ElectronIdentity.Resolved {
        setupLock.lock(); setupStopped = false; setupLock.unlock()
        let wait = NetWait(
            budget: Options.seconds("STELLA_LAUNCHER_NET_WAIT_SECONDS", 600),
            progress: { [weak self] in self?.setupProgress() ?? "" },
            stop: { [weak self] in self?.setupStopRequested ?? true },
            waiting: { [weak self] kind in self?.ui.setupWait(kind.map(Launcher.waitText)) })
        while true {
            do {
                return try prepareForLaunch()
            } catch let retry as RetryableError {
                log("install: \(retry)\(retry.kind == .network ? " (network; waiting for the connection)" : " (missing or damaged; fetching it again)")")
                if setupStopRequested { throw SetupStopped() }
                guard wait.wait(retry) else {
                    if setupStopRequested { throw SetupStopped() }
                    throw SetupGaveUp(error: retry)
                }
            }
        }
    }

    private var setupStopRequested: Bool {
        setupLock.lock(); defer { setupLock.unlock() }
        return setupStopped
    }

    private func stopSetupWait() {
        log("ui: closed while setup waits; stopping it")
        setupLock.lock(); setupStopped = true; setupLock.unlock()
    }

    private func setupProgress() -> String {
        let fm = FileManager.default
        func shallow(_ dir: URL) -> (Int, UInt64) {
            let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
            var bytes: UInt64 = 0
            for name in names {
                let size = (try? fm.attributesOfItem(atPath: dir.appendingPathComponent(name).path)[.size]) as? NSNumber
                bytes += size?.uint64Value ?? 0
            }
            return (names.count, bytes)
        }
        let runtimes = shallow(paths.runtimes)
        let pack = shallow(paths.app.appendingPathComponent(".git-hydrate/objects/pack"))
        let marks = [paths.app, paths.app.appendingPathComponent(".git"), paths.app.appendingPathComponent("node_modules")]
            .map { fm.fileExists(atPath: $0.path) ? "1" : "0" }.joined()
        return "\(Net.received)|\(runtimes.0):\(runtimes.1)|\(pack.0):\(pack.1)|\(marks)|\(state.current.bundleCommit ?? "")"
    }

    private func status(_ text: String) {
        let steps: [(prefix: String, status: String, from: Double, to: Double)] = [
            ("Downloading git", "Getting things ready…", 0.02, 0.10),
            ("Downloading Stella", "Downloading Stella…", 0.10, 0.30),
            ("Downloading Bun", "Getting things ready…", 0.30, 0.40),
            ("Installing Stella's dependencies", "Setting things up…", 0.40, 0.75),
            ("Preparing Stella", "Finishing up…", 0.75, 0.85),
            ("Setting up Stella.app", "Finishing up…", 0.85, 0.94),
        ]
        let step = steps.first { text.hasPrefix($0.prefix) }
        log("progress: \(text)")
        ui.update(show: .reveal) {
            $0.phase = .starting
            $0.status = step?.status ?? text
            if let step {
                $0.progress = step.from
                $0.progressTo = step.to
            }
        }
    }

    private var backend: String { options.backend ?? paths.server?.origin ?? Pins.defaultBackendURL }

    private func followServerFile() {
        guard options.backend == nil else { return }
        let next = ServerConfig.load(paths.serverFile)
        guard next != paths.server else { return }
        if hydrationRunning {
            log("server: first-install setup of \(paths.app.path) is still running; switching once it has finished")
            waitForHydration(abandoningWait: true)
        }
        retireHydration()
        log("server: \(paths.server?.origin ?? "default") -> \(next?.origin ?? "default")")
        paths.server = next
        state.replace(LauncherState.load(paths))
    }

    private func retryIdentityInBackground(_ version: String) {
        guard identityRetry != version else { return }
        identityRetry = version
        let paths = self.paths
        let env = baseEnvironment()
        let interval = Options.seconds("STELLA_LAUNCHER_IDENTITY_RETRY_SECONDS", 15 * 60)
        DispatchQueue.global(qos: .utility).async {
            while true {
                Thread.sleep(forTimeInterval: interval)
                if ElectronIdentity.retryDownload(paths: paths, version: version, env: env) {
                    log("identity: signed Stella.app for Electron \(version) downloaded; used from the next launch")
                    return
                }
            }
        }
    }

    private func prepareForLaunch() throws -> ElectronIdentity.Resolved {
        let fm = FileManager.default
        if hydrationRunning {
            log("launcher: first-install setup is still running; waiting for it before starting Stella")
            waitForHydration(abandoningWait: true)
        }
        followServerFile()
        let gitDir = paths.app.appendingPathComponent(".git")
        if state.current.bundleCommit != nil, !hydrationStarted, fm.fileExists(atPath: gitDir.path),
           fm.fileExists(atPath: paths.app.path) {
            log("hydrate: an earlier hydration stopped before signing its checkout; hydrating again")
            try? fm.removeItem(at: gitDir)
        }
        let firstInstall = !fm.fileExists(atPath: gitDir.path)
        let bundleBeforeReady = state.current.bundleCommit != nil && state.current.bundleReadyAt == nil
        if firstInstall && (!fm.fileExists(atPath: paths.app.path) || setup.installFailed || bundleBeforeReady) {
            setup.begin(.install, step: "bootstrap")
        }
        if firstInstall {
            try fm.createDirectory(at: paths.runtimes, withIntermediateDirectories: true)
            try fm.createDirectory(at: paths.logs, withIntermediateDirectories: true)
            Install.prefetchBun(paths: paths, baseEnv: baseEnvironment(), localBun: options.localBun)
        }

        if firstInstall && fm.fileExists(atPath: paths.app.path) && state.current.bundleCommit == nil && !hydrationStarted {
            let aside = paths.app.deletingLastPathComponent()
                .appendingPathComponent("app.unfinished-\(Int(Date().timeIntervalSince1970))")
            try fm.moveItem(at: paths.app, to: aside)
            log("install: \(paths.app.path) was never finished; moved it to \(aside.path)")
        }

        if firstInstall && !fm.fileExists(atPath: paths.app.path) && !electronForced {
            var manifest = Options.nonEmpty("STELLA_LAUNCHER_BUNDLE_MANIFEST")
            var offerBranch = UpstreamChannel.followed
            let publishedManifest = manifest == nil && options.source == nil && options.backend == nil && paths.server == nil
            if manifest == nil && options.source == nil {
                setup.step("bootstrap")
                let access = try Install.bootstrapAccess(backend: backend, setup: true)
                manifest = access.bundleManifest
                offerBranch = access.bundleBranch
                if manifest == nil {
                    if publishedManifest {
                        throw RetryableError(kind: .bundle, description: "Stella's servers offered no app bundle.",
                                             url: URL(string: backend))
                    }
                    log("install: \(backend) offers no app bundle; using the app source")
                }
            }
            if let manifest {
                setupPublishedBundle = false
                setup.step("bundle")
                let result = try Install.installBundle(
                    paths: paths, manifest: manifest, expectedBranch: offerBranch, prefetchEngine: options.engineBin == nil,
                    progress: status)
                if case let .installed(bundle) = result {
                    setupPublishedBundle = publishedManifest
                    var fresh = LauncherState()
                    fresh.installedAt = ISO8601DateFormatter().string(from: Date())
                    fresh.bundleCommit = bundle.commit
                    fresh.bundleHistory = bundle.history?.ref
                    fresh.bundleHistorySha256 = bundle.history?.sha256
                    fresh.bundleTree = bundle.tree
                    fresh.bundleBranch = bundle.branch
                    state.replace(fresh)
                    state.update(paths) { _ in }
                } else {
                    log("install: no app bundle for \(Pins.platformKey); using the app source")
                }
            }
        }

        if !fm.fileExists(atPath: gitDir.path), let commit = state.current.bundleCommit, fm.fileExists(atPath: paths.app.path) {
            for dir in [paths.root, paths.logs, paths.runtimes, paths.bundles] {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            }
            if signer == nil { signer = try TreeSigner(paths: paths) }
            if engineRequested {
                setup.step("bun")
                let bun = try Install.ensureBun(paths: paths, baseEnv: baseEnvironment(), localBun: options.localBun, progress: status)
                self.bun = bun
                setup.step("engine")
                let engine = try Install.ensureEngine(paths: paths, localBin: options.engineBin, progress: status)
                self.engine = engine
                setup.step("start")
                bundleStage = true
                if !hydrationStarted {
                    hydrationStepName = "pending"
                    writeHydration("pending")
                }
                log("install: starting stella-engine \(engine.version) from the app bundle \(commit.prefix(12)); hydrating once Stella is up")
                return ElectronIdentity.Resolved(app: paths.app, pendingVersion: nil)
            }
            log("install: Electron starts here; hydrating the app bundle first")
            status("Installing Stella's dependencies…")
            setup.step("bun")
            self.bun = try Install.ensureBun(paths: paths, baseEnv: baseEnvironment(), localBun: options.localBun, progress: status)
            try hydrate(rune: false)
        }
        bundleStage = false

        setup.step("git")
        let (git, signer) = try tools()
        let env = baseEnvironment()

        if !fm.fileExists(atPath: gitDir.path) {
            setup.step("source")
            try Install.cloneSource(paths: paths, git: git, source: source, progress: status)
            setup.step("sign")
            try signer.signHead(git: git, app: paths.app, expected: nil)
            var fresh = LauncherState()
            fresh.installedAt = ISO8601DateFormatter().string(from: Date())
            state.replace(fresh)
            state.update(paths) { _ in }
            if !engineRequested { ElectronIdentity.prefetch(paths: paths, env: env) }
        }

        InterruptedMove.settle(git: git, signer: signer, app: paths.app)
        excludeMergeTemps(git)
        if let changes = try signer.outsideChanges(git: git, app: paths.app) {
            if changes.files.isEmpty {
                log("verify: HEAD \(changes.head.prefix(12)) (tree \(changes.tree.prefix(12))) has no signature this install accepts")
            } else {
                log("verify: \(changes.files.count) file(s) changed outside Stella since the last signed version (HEAD \(changes.head.prefix(12)), tree \(changes.tree.prefix(12)))")
            }
            throw OutsideChangesFound(changes: changes)
        }
        log("verify: HEAD signed and clean")
        if !LauncherTrial.pending { signer.ratchet(git: git, app: paths.app) }
        do { try healReturnedVersion(git: git, signer: signer) } catch { log("heal: \(error)") }
        takePublishedEngineVersion(git: git, signer: signer)
        let rune = engineRequested
        if rune && options.engineBin == nil { Install.prefetchEngine(paths: paths) }

        setup.step("bun")
        let (bun, bunVersion) = try Install.ensureBun(
            paths: paths, baseEnv: env, localBun: options.localBun, progress: status)
        self.bun = (bun, bunVersion)
        let runtimes = Runtimes(bunBin: bun, bunVersion: bunVersion, git: git)
        self.runtimes = runtimes
        setup.step("packages")
        let electron = try Prepare.run(paths: paths, runtimes: runtimes, env: baseEnvironment(),
                                       rune: rune, state: state, progress: status)
        engine = nil
        if rune {
            setup.step("engine")
            let engine = try Install.ensureEngine(paths: paths, localBin: options.engineBin, progress: status)
            log("launcher: starting stella-engine \(engine.version) (\(engine.bin.path)) instead of Electron")
            self.engine = engine
        }
        setup.step("start")
        return electron
    }

    private var electronForced: Bool {
        if sourceIsRuneOnly { return false }
        return options.engine.map { $0 != "rune" } ?? false
    }

    private var hydrationStarted: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrating
    }

    private var quitDuringSetupTest: Bool {
        options.selfTest && ProcessInfo.processInfo.environment["STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP"] == "1"
    }

    private func finishSetupBeforeExit() -> Bool {
        guard hydrationRunning else { return false }
        log("launcher: Stella quit during its first-install setup; finishing that before exiting")
        finishLock.lock()
        finishingSetup = true
        reopenedDuringSetup = false
        finishLock.unlock()
        var reopened = false
        var leftWaiting = false
        while hydrationRunning && !reopened {
            if !leftWaiting && hydrationWaiting {
                log("launcher: first-install setup is waiting for the connection; the next start finishes it")
                leftWaiting = true
                hydrationLock.lock(); hydrationAbandon = true; hydrationLock.unlock()
            }
            Thread.sleep(forTimeInterval: 0.2)
            finishLock.lock()
            reopened = reopenedDuringSetup
            finishLock.unlock()
        }
        finishLock.lock()
        finishingSetup = false
        reopenedDuringSetup = false
        finishLock.unlock()
        if leftWaiting && !reopened { return false }
        log(reopened ? "launcher: Stella was opened again while setup finished; starting it"
                     : "launcher: first-install setup finished; exiting")
        return reopened
    }

    private var hydrationRunning: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrating && !hydrationFinished
    }

    private var hydrationWaiting: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrating && !hydrationFinished && hydrationWait != nil
    }

    private func waitForHydration(abandoningWait: Bool) {
        var asked = false
        while hydrationRunning {
            if abandoningWait && !asked && hydrationWaiting {
                log("launcher: setup is waiting for the connection; it carries on after this")
                hydrationLock.lock(); hydrationAbandon = true; hydrationLock.unlock()
                asked = true
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    private func writeHydration(_ status: String, error: String? = nil) {
        var body: [String: Any] = ["status": status, "pid": Int(getpid()), "step": hydrationStepName]
        if let error { body["error"] = error }
        hydrationLock.lock()
        let waiting = hydrationWait == .network
        hydrationLock.unlock()
        if status == "running" && waiting { body["waitingForConnection"] = true }
        guard var data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]) else { return }
        data.append(0x0A)
        try? data.write(to: paths.hydrationFile, options: .atomic)
    }

    private func hydrationStep(_ step: String) {
        setup.step(step)
        hydrationStepName = step
        writeHydration("running")
        log("hydrate: \(step)")
    }

    private func retireHydration() {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        guard hydrating, hydrationFinished else { return }
        hydrating = false
        hydrationFinished = false
        hydrationStepName = "pending"
    }

    private func startHydration() {
        hydrationLock.lock()
        if hydrating && hydrationFinished {
            hydrating = false
            hydrationFinished = false
            hydrationStepName = "pending"
        }
        guard !hydrating else {
            hydrationLock.unlock()
            return
        }
        hydrating = true
        hydrationFinished = false
        hydrationWait = nil
        hydrationAbandon = false
        hydrationLock.unlock()
        let thread = Thread { [self] in
            let started = Date()
            setup.begin(.hydrate, step: "git")
            let wait = NetWait(
                budget: Options.seconds("STELLA_LAUNCHER_HYDRATE_WAIT_SECONDS", 1800),
                progress: { [weak self] in self?.setupProgress() ?? "" },
                stop: { [weak self] in self?.hydrationAbandonRequested ?? true },
                waiting: { [weak self] kind in
                    guard let self else { return }
                    self.hydrationLock.lock(); self.hydrationWait = kind; self.hydrationLock.unlock()
                    self.writeHydration("running")
                })
            hydrationSigned = false
            var failure: Error?
            while true {
                do {
                    try hydrate(rune: true)
                    failure = nil
                    break
                } catch let retry as RetryableError {
                    failure = retry
                    log("hydrate: \(retry)\(retry.kind == .network ? " (network; waiting for the connection)" : " (missing or damaged; fetching it again)")")
                    guard !hydrationAbandonRequested, wait.wait(retry) else { break }
                    log("hydrate: trying again from \(hydrationStepName)")
                } catch {
                    failure = error
                    break
                }
            }
            if failure == nil {
                hydrationStepName = "done"
                writeHydration("done")
                log("hydrate: done in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
                setup.end(.hydrate, "done")
            } else if let failure, hydrationAbandonRequested {
                log("hydrate: stopped waiting at \(hydrationStepName) (\(failure)); the next start carries on")
                writeHydration("pending")
                setup.end(.hydrate, "abandoned")
            } else if let failure {
                log("hydrate: failed at \(hydrationStepName): \(failure)")
                writeHydration("failed", error: "\(failure)")
                setup.end(.hydrate, "failed", failure: "\(failure)")
            }
            setup.flush()
            hydrationLock.lock()
            if let owed = knownGoodOwed { markKnownGood(owed) }
            knownGoodOwed = nil
            hydrationFinished = true
            hydrationLock.unlock()
        }
        // Default, not utility (Shell.run passes it on): utility keeps git and bun on the
        // efficiency cores with throttled I/O, so any other load on the Mac stretched a 3 s
        // hydration to 35 s (and the old fetch path's checkout from 0.3 to 10 s).
        thread.qualityOfService = .default
        thread.start()
    }

    private func markBundleKnownGood(_ commit: String) {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        if hydrating && !hydrationFinished {
            knownGoodOwed = commit
            log("supervisor: \(Int(options.stableSeconds))s stable on the app bundle \(commit.prefix(12)); marking it known-good once setup finishes")
        } else {
            markKnownGood(commit)
        }
    }

    private func markKnownGood(_ commit: String) {
        // Without the checkout, git would look for a repository above the app folder.
        guard FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) else {
            log("supervisor: \(commit.prefix(12)) ran stable, but its checkout isn't there; not marking it known-good")
            return
        }
        do {
            let (git, _) = try tools(quiet: true)
            try git.run(["update-ref", Launcher.knownGoodRef, commit], cwd: paths.app)
            log("supervisor: \(Int(options.stableSeconds))s stable; \(Launcher.knownGoodRef) = \(commit.prefix(12)) (the app bundle's)")
        } catch {
            log("supervisor: could not mark known-good: \(error)")
        }
    }

    private var hydrationAbandonRequested: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrationAbandon
    }

    private func hydrate(rune: Bool) throws {
        let fm = FileManager.default
        let app = paths.app
        let finalDir = app.appendingPathComponent(".git")
        if state.current.bundleCommit == nil, hydrationSigned, fm.fileExists(atPath: finalDir.path) {
            try hydratePackages(rune: rune, packagesBeside: DispatchGroup())
            return
        }
        guard let commit = state.current.bundleCommit else { throw LauncherError("No app bundle to hydrate.") }
        let hydrateDir = app.appendingPathComponent(".git-hydrate")
        let main = Pins.upstreamBranch
        let upstream = Pins.upstreamRemoteName
        var placed = false
        var succeeded = false
        var keepFetched = false
        defer {
            if !succeeded {
                if !keepFetched { try? fm.removeItem(at: hydrateDir) }
                if placed { try? fm.removeItem(at: finalDir) }
            }
        }
        do {

        hydrationStep("git")
        let packagesBeside = DispatchGroup()
        if let bun {
            packagesBeside.enter()
            let env = baseEnvironment()
            let thread = Thread { [self] in
                defer { packagesBeside.leave() }
                do {
                    try Prepare.packages(paths: paths, bunBin: bun.bin, env: env, rune: rune, state: state,
                                         hydration: paths.hydrationFile, progress: { _ in })
                } catch {
                    log("hydrate: packages beside git failed (\(error)); trying again after it")
                }
            }
            thread.qualityOfService = .default
            thread.start()
        }
        defer { packagesBeside.wait() }
        let (git, signer) = try tools(quiet: bundleStage)
        let remote: String
        var auth: [String: String] = [:]
        if let source = options.source {
            remote = source
        } else {
            let access = try Install.bootstrapAccess(backend: backend)
            remote = access.remote
            auth = [
                "GIT_CONFIG_COUNT": "2",
                "GIT_CONFIG_KEY_0": "http.extraHeader",
                "GIT_CONFIG_VALUE_0": "Authorization: Bearer \(access.token)",
                "GIT_CONFIG_KEY_1": "protocol.version",
                "GIT_CONFIG_VALUE_1": "1",
            ]
        }
        let gd = ["--git-dir", hydrateDir.path]
        let hgit = { (args: [String]) throws -> String in
            try git.run(gd + ["--work-tree", app.path] + args, cwd: app)
        }
        if fm.fileExists(atPath: hydrateDir.path) {
            if (try? git.raw(gd + ["rev-parse", "--git-dir"], cwd: app).code) == 0 {
                log("hydrate: using what an earlier try fetched")
            } else {
                try? fm.removeItem(at: hydrateDir)
            }
        }
        _ = try hgit(["init", "-q"])
        _ = try hgit(["symbolic-ref", "HEAD", "refs/heads/\(main)"])
        if (try? git.raw(gd + ["config", "--get", "remote.\(upstream).url"], cwd: app).code) == 0 {
            _ = try hgit(["remote", "set-url", upstream, remote])
        } else {
            _ = try hgit(["remote", "add", upstream, remote])
        }
        let named = options.sourceRef
        let localRef = { (branch: String) in "refs/remotes/\(upstream)/\(named == nil ? main : branch)" }
        let haveCommit = (try? git.raw(gd + ["cat-file", "-e", "\(commit)^{commit}"], cwd: app).code) == 0
        if haveCommit || hydrateHistory(git: git, gitDir: hydrateDir, commit: commit) {
            _ = try hgit(["update-ref", localRef(options.sourceRef ?? main), commit])
        } else {
            let fetchStarted = Date()
            let fetchBranch = { (branch: String) throws -> String in
                try git.runNet(gd + ["fetch", "-q", "--no-tags", upstream, "+refs/heads/\(branch):\(localRef(branch))"],
                               cwd: app, extraEnv: auth, url: remote)
                return branch
            }
            let branch = try options.sourceRef.map(fetchBranch) ?? UpstreamChannel.withFallback(fetchBranch)
            log("hydrate: fetched \(branch) in \(String(format: "%.1f", Date().timeIntervalSince(fetchStarted)))s")
        }
        if try git.raw(gd + ["cat-file", "-e", "\(commit)^{commit}"], cwd: app).code != 0 {
            try git.runNet(gd + ["fetch", "-q", "--no-tags", upstream, commit], cwd: app, extraEnv: auth, url: remote)
        }
        _ = try hgit(["update-ref", "refs/heads/\(main)", commit])
        _ = try hgit(["config", "branch.\(main).remote", upstream])
        _ = try hgit(["config", "branch.\(main).merge", "refs/heads/\(main)"])
        _ = try hgit(["reset", "-q"])
        let changed = try hgit(["status", "--porcelain=v1", "--untracked-files=no"])
        guard changed.isEmpty else {
            throw LauncherError("The app bundle differs from \(commit.prefix(12)): \(changed.prefix(300))")
        }
        let signedTree = state.current.bundleTree
        if let signedTree {
            let tree = try hgit(["rev-parse", "--verify", "\(commit)^{tree}"])
            guard tree == signedTree else {
                throw LauncherError("The app bundle's \(commit.prefix(12)) has the tree \(tree.prefix(12)), not the signed \(signedTree.prefix(12)).")
            }
        }
        AppRelease.noteRemote(remote)
        if AppRelease.on {
            do {
                try AppRelease.fetchNotes(git: git, gitDir: hydrateDir, target: upstream, url: remote, env: auth, cwd: app)
            } catch let error where signedTree != nil {
                log("hydrate: could not fetch the release notes (\(error)); the signed manifest covers \(commit.prefix(12))")
            }
        }
        try AppRelease.requireSource(
            git: git, gitDir: hydrateDir, commit: commit,
            branch: state.current.bundleBranch ?? options.sourceRef ?? UpstreamChannel.followed,
            verifiedAlready: signedTree != nil, apply: true, paths: paths, cwd: app)
        try fm.moveItem(at: hydrateDir, to: finalDir)
        placed = true
        // init with --work-tree records it; a clone does not.
        _ = try? git.raw(["config", "--unset", "core.worktree"], cwd: app)

        hydrationStep("sign")
        try signer.signHead(git: git, app: app, expected: commit)
        state.update(paths) {
            $0.bundleCommit = nil
            $0.bundleHistory = nil
            $0.bundleHistorySha256 = nil
            $0.bundleReadyAt = nil
            $0.bundleTree = nil
            $0.bundleBranch = nil
        }
        placed = false
        hydrationSigned = true
        for name in (try? fm.contentsOfDirectory(atPath: paths.runtimes.path)) ?? [] where name.hasPrefix("stella-history-") {
            try? fm.removeItem(at: paths.runtimes.appendingPathComponent(name))
        }

        try hydratePackages(rune: rune, packagesBeside: packagesBeside)
        succeeded = true
        } catch {
            keepFetched = Net.retryKind(error) != nil
            throw error
        }
    }

    private func hydratePackages(rune: Bool, packagesBeside: DispatchGroup) throws {
        hydrationStep("packages")
        packagesBeside.wait()
        let (git, _) = try tools(quiet: bundleStage)
        guard let bun else { throw LauncherError("Bun is not set up yet.") }
        let runtimes = Runtimes(bunBin: bun.bin, bunVersion: bun.version, git: git)
        self.runtimes = runtimes
        _ = try Prepare.run(paths: paths, runtimes: runtimes, env: baseEnvironment(), rune: rune, state: state,
                            hydration: paths.hydrationFile, progress: { _ in })
    }

    private func hydrateHistory(git: GitTool, gitDir: URL, commit: String) -> Bool {
        let current = state.current
        guard let ref = current.bundleHistory, let sha = current.bundleHistorySha256 else { return false }
        let fm = FileManager.default
        let started = Date()
        let packDir = gitDir.appendingPathComponent("objects/pack")
        let pack = packDir.appendingPathComponent("pack-stella-history.pack")
        do {
            try fm.createDirectory(at: packDir, withIntermediateDirectories: true)
            if Install.isURL(ref) {
                guard let url = URL(string: ref) else { throw LauncherError("Bad history pack URL \(ref).") }
                let downloaded = paths.runtimes.appendingPathComponent("stella-history-\(sha.prefix(16)).pack")
                try Net.download(url, to: downloaded, sha256: sha, waits: false)
                try? fm.removeItem(at: pack)
                try fm.moveItem(at: downloaded, to: pack)
            } else {
                try? fm.removeItem(at: pack)
                try fm.copyItem(at: URL(fileURLWithPath: ref), to: pack)
                guard try sha256File(pack) == sha.lowercased() else { throw LauncherError("Checksum mismatch for \(ref).") }
            }
            _ = try git.run(["--git-dir", gitDir.path, "index-pack", pack.path], cwd: paths.app)
            guard try git.raw(["--git-dir", gitDir.path, "cat-file", "-e", "\(commit)^{commit}"], cwd: paths.app).code == 0 else {
                throw LauncherError("The history pack has no \(commit.prefix(12)).")
            }
            log("hydrate: history from the app bundle in \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
            return true
        } catch {
            log("hydrate: no history from the app bundle (\(error)); fetching it")
            for ext in ["pack", "idx", "rev"] {
                try? fm.removeItem(at: packDir.appendingPathComponent("pack-stella-history.\(ext)"))
            }
            return false
        }
    }

    private var sourceIsRuneOnly: Bool {
        let fm = FileManager.default
        return !fm.fileExists(atPath: paths.app.appendingPathComponent("packages/desktop/electron/start.mjs").path)
            && fm.fileExists(atPath: paths.app.appendingPathComponent("packages/desktop-rune/host/main.tsx").path)
    }

    private var engineRequested: Bool {
        if sourceIsRuneOnly { return true }
        if let engine = options.engine { return engine == "rune" }
        if options.engineBin != nil { return true }
        return Install.engineAvailable(paths: paths)
    }

    var followsRune: Bool {
        if sourceIsRuneOnly { return true }
        if electronForced { return false }
        if FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) {
            return Install.engineAvailable(paths: paths)
        }
        return true
    }
    private func tools(quiet: Bool = false) throws -> (GitTool, TreeSigner) {
        for dir in [paths.root, paths.logs, paths.runtimes, paths.bundles] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        let progress: (String) -> Void = quiet ? { log("hydrate: \($0)") } : status
        let git = try self.git ?? Install.ensureGit(paths: paths, baseEnv: baseEnvironment(), progress: progress)
        self.git = git
        let signer = try self.signer ?? TreeSigner(paths: paths)
        self.signer = signer
        return (git, signer)
    }

    private func installFacts() -> (version: String, hasKnownGood: Bool) {
        let gitBin = paths.runtimes.appendingPathComponent("git-\(Pins.gitVersion)/bin/git")
        if git == nil, FileManager.default.isExecutableFile(atPath: gitBin.path) {
            git = try? Install.ensureGit(paths: paths, baseEnv: baseEnvironment(), progress: { _ in })
        }
        guard let git, FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) else {
            return ("", false)
        }
        let version = (try? git.run(["rev-parse", "--short=7", "HEAD"], cwd: paths.app)) ?? ""
        return (version, hasKnownGood())
    }

    private var source: Install.Source {
        if let source = options.source {
            return .explicit(source, ref: options.sourceRef)
        }
        return .upstream(backend: backend)
    }

    private func baseEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let usesTestKey = !(env["STELLA_LAUNCHER_KEY_FILE"] ?? "").isEmpty
        var stripped = ["STELLA_LAUNCHER_KEY_FILE", "STELLA_LAUNCHER_ROOT", "ELECTRON_RUN_AS_NODE",
                        "STELLA_V2_DEV_DATA_DIR", "STELLA_APP_DIR", "STELLA_RUNTIME_STATE_DIR",
                        "STELLA_DEV_RESTART_REQUEST_FILE", "STELLA_DEV_USER_QUIT_REQUEST_FILE",
                        "STELLA_ELECTRON_DEV_RUNNER_PID", "STELLA_ELECTRON_READY_FILE", "NODE_OPTIONS",
                        "STELLA_LAUNCHER_ENGINE", "STELLA_LAUNCHER_ENGINE_BIN", "STELLA_RUNE_ROOT", "STELLA_RUNE_BUN",
                        "STELLA_RUNE_SERVICES", "STELLA_APP_HYDRATION", "STELLA_LAUNCHER_STATUS_FILE", "STELLA_LAUNCHER_SOCKET",
                        ElectronProcess.earlierSessionsVariable, "STELLA_LAUNCH_QUIET", QuietRestart.environment]
        let harness = ["STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY", "STELLA_V2_DEV_USER_DATA_DIR",
                       "STELLA_REMOTE_DEBUG_PORT", "STELLA_DEV_HARNESS_SESSION_TOKEN",
                       "STELLA_DRAFT_COPY", "STELLA_DRAFT_AI", "STELLA_STAND_IN_SCRIPT", "STELLA_LENT_AI_FILE"]
        if !(paths.isolated && usesTestKey) { stripped += harness }
        for key in stripped {
            env.removeValue(forKey: key)
        }
        if paths.isolated {
            env.removeValue(forKey: "STELLA_DATA_DIR")
        }
        if (env["STELLA_RELEASES_URL"] ?? "").isEmpty {
            env["STELLA_RELEASES_URL"] = Deployment.releasesURL
        }
        var front: [String] = []
        if let bin = runtimes?.bunBin ?? bun?.bin { front.append(bin.deletingLastPathComponent().path) }
        if let root = (git ?? (bundleStage ? Install.plannedGit(paths: paths, baseEnv: [:]) : nil))?.root {
            front.append(root.appendingPathComponent("bin").path)
        }
        let existing = env["PATH"].flatMap { $0.isEmpty ? nil : $0 } ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = (front + [existing]).joined(separator: ":")
        return env
    }

    private func electronEnvironment() -> [String: String] {
        var env = baseEnvironment()
        env["STELLA_LAUNCHER"] = "1"
        env["VITE_STELLA_BACKEND_URL"] = backend
        env["STELLA_LAUNCHER_DATA_DIR"] = paths.root.path
        env["STELLA_LAUNCHER_VERSION"] = String(LauncherUpdater.ownVersion)
        env["STELLA_LAUNCHER_PUBLISHED"] = Deployment.published ? "1" : "0"
        env["STELLA_LAUNCHER_INSTANCE"] = Launcher.instance
        env["STELLA_LAUNCHER_STARTUP_INFO"] = "1"
        env["STELLA_LAUNCHER_HANDOVER"] = "1"
        env["STELLA_LAUNCHER_SIGN_COMMIT"] = "1"
        if options.source == nil { env[UpstreamChannel.env] = UpstreamChannel.followable }
        env.removeValue(forKey: "STELLA_LAUNCHER_SERVER_ID")
        env.removeValue(forKey: "STELLA_LAUNCHER_SERVER_NAME")
        if options.backend == nil, let server = paths.server {
            env["STELLA_LAUNCHER_SERVER_ID"] = server.serverId
            env["STELLA_LAUNCHER_SERVER_NAME"] = server.name
        }
        if let bin = runtimes?.bunBin ?? bun?.bin { env["STELLA_BUN_PATH"] = bin.path }
        if let quiet = QuietRestart.current { env["STELLA_LAUNCH_QUIET"] = quiet }
        if let runtimes {
            for (key, value) in runtimes.git.runtimeEnv { env[key] = value }
        } else if bundleStage {
            for (key, value) in Install.plannedGit(paths: paths, baseEnv: [:]).runtimeEnv { env[key] = value }
        }
        if let signer { env["STELLA_LAUNCHER_PUBKEY"] = signer.publicKeySPKIBase64 }
        env.removeValue(forKey: "STELLA_LAUNCHER_TREE_KEY")
        if let signer, let git {
            if let treeKey = signer.treePublicKey(git: git) { env["STELLA_LAUNCHER_TREE_KEY"] = treeKey }
        }
        if bundleStage {
            env["STELLA_APP_HYDRATION"] = paths.hydrationFile.path
            env["GIT_CEILING_DIRECTORIES"] = paths.root.path
        }
        if paths.isolated {
            env["STELLA_LAUNCHER_USER_DATA_DIR"] = paths.isolatedUserData.path
            env["STELLA_DATA_DIR"] = paths.isolatedHome.path
            env["STELLA_V2_DEV_DATA_DIR"] = paths.isolatedHome.path
        }
        return env
    }

    enum Outcome {
        case quit
        case quitBeforeReady([String])
        case relaunch
        case crashed(sinceReady: TimeInterval, detail: String, output: [String])
        case failed(String, [String])
    }

    private static var starts = 0

    /// Each start's status file and reconnect socket live in the launcher's private run folder; a socket path too long
    /// for an address goes to the user's private temporary folder instead.
    /// Temp packs a fetch ended mid-transfer leaves in the checkout (git removes its lock files on SIGTERM, not these),
    /// once nothing can still be writing them: before a start, older than a minute.
    private func sweepTmpPacks() {
        let dir = paths.app.appendingPathComponent(".git/objects/pack")
        let fm = FileManager.default
        guard let names = try? fm.contentsOfDirectory(atPath: dir.path) else { return }
        var count = 0
        var bytes: UInt64 = 0
        for name in names where name.hasPrefix("tmp_") {
            let path = dir.appendingPathComponent(name).path
            guard let attrs = try? fm.attributesOfItem(atPath: path), attrs[.type] as? FileAttributeType == .typeRegular,
                  let modified = attrs[.modificationDate] as? Date, Date().timeIntervalSince(modified) > 60 else { continue }
            let size = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
            if unlink(path) == 0 {
                count += 1
                bytes += size
            }
        }
        if count > 0 { log("supervisor: removed \(count) temp pack file(s) (\(bytes >> 20) MB) an ended fetch left") }
    }
    private func startLiveness() -> ElectronProcess.Liveness {
        let run = paths.root.appendingPathComponent("run")
        try? FileManager.default.createDirectory(at: run, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        if let names = try? FileManager.default.contentsOfDirectory(atPath: run.path) {
            for name in names where name.hasPrefix("start-") {
                let file = run.appendingPathComponent(name)
                if let modified = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date,
                   Date().timeIntervalSince(modified) > 10 * 86400 {
                    unlink(file.path)
                }
            }
        }
        let name = "start-\(getpid())-\(Launcher.starts)"
        Launcher.starts += 1
        var socket = run.appendingPathComponent("\(name).sock").path
        if socket.utf8.count >= 100 {
            socket = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("stella-\(name).sock").path
        }
        let lose = paths.isolated && ProcessInfo.processInfo.environment["STELLA_LAUNCHER_TEST_LOST_PIPE"] == "1"
        if lose { socket = run.appendingPathComponent("\(name)-lost.sock").path }
        return ElectronProcess.Liveness(socketPath: socket, statusFile: run.appendingPathComponent("\(name).json"), loseChannel: lose)
    }

    private func supervise(electronApp: URL) -> Outcome {
        let ended = superviseRun(electronApp: electronApp)
        if setup.active(.start) {
            switch ended {
            case .quit, .relaunch, .crashed:
                setup.end(.start, nil)
            case .quitBeforeReady:
                setup.end(.start, "failed", failure: "Stella quit before it finished starting.", startup: setupStartup)
            case let .failed(reason, _):
                setup.end(.start, "failed", failure: reason, startup: setupStartup)
            }
        }
        return ended
    }

    private func superviseRun(electronApp: URL) -> Outcome {
        guard signer != nil else { return .failed("The launcher is not set up.", []) }
        let spawnedHead = bundleStage ? "" : (try? git?.run(["rev-parse", "HEAD"], cwd: paths.app)) ?? ""
        let spawnedBundle = bundleStage ? state.current.bundleCommit : nil
        var release: String?
        if options.source == nil, options.backend == nil, paths.server == nil {
            if bundleStage && setupPublishedBundle { release = state.current.bundleCommit }
            else if let git, !spawnedHead.isEmpty,
                    refCommit(git, "refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)") == spawnedHead {
                release = spawnedHead
            }
        }
        setupStartup = SetupStartup(appRelease: release, engineVersion: engine.map { release == nil ? "other" : $0.version })
        setupStartup?.head = spawnedHead
        let countsStart = !setup.active(.install)
        let startVersion = SetupReport.startVersion(commit: spawnedHead.isEmpty ? spawnedBundle ?? "" : spawnedHead,
                                                    engine: engine?.version)
        let child = engine == nil ? "Electron" : "stella-engine"
        let process: ElectronProcess
        let liveness = startLiveness()
        do {
            if let engine {
                sweepTmpPacks()
                var env = electronEnvironment()
                env["STELLA_LAUNCHER_ENGINE"] = "rune"
                env["STELLA_RUNE_SERVICES"] = "1"
                env.removeValue(forKey: "BUN_RUNTIME_TRANSPILER_CACHE_PATH")
                env["MIMALLOC_PURGE_DELAY"] = "0"
                env["STELLA_RUNE_ROOT"] = paths.app.appendingPathComponent("packages/desktop-rune").path
                if let bin = runtimes?.bunBin ?? bun?.bin { env["STELLA_RUNE_BUN"] = bin.path }
                ElectronProcess.ownPrograms(roots: [paths.root, paths.app.deletingLastPathComponent()],
                                            executables: [engine.bin] + [runtimes?.bunBin ?? bun?.bin].compactMap { $0 })
                process = try ElectronProcess(
                    executable: engine.bin, args: [], cwd: paths.app, env: env, logFile: paths.electronLog, isEngine: true,
                    liveness: liveness)
            } else {
                process = try ElectronProcess(
                    executable: electronApp.appendingPathComponent("Contents/MacOS/Electron"),
                    // Stella doesn't use AppKit window restoration. Skipping it
                    // keeps launch independent of the persistent-UI service, whose
                    // XPC call at launch can block Electron's main thread forever.
                    args: [paths.app.path, "-ApplePersistenceIgnoreState", "YES"],
                    cwd: paths.app,
                    env: electronEnvironment(),
                    logFile: paths.electronLog,
                    liveness: liveness)
            }
        } catch {
            setupStartup?.termination = "spawn-failed"
            if countsStart { setup.beginStart(version: startVersion, readyFile: paths.startReadyFile) }
            return .failed("Stella could not be started: \(error)", [])
        }
        if let quiet = QuietRestart.current { log("launcher: quiet restart (\(quiet))") }
        setupStartup?.spawned()
        if countsStart {
            setup.beginStart(version: startVersion, readyFile: paths.startReadyFile)
            process.after(SetupReport.startTouchSeconds, "start-touch")
        }
        current = process
        defer {
            current = nil
            process.closeChannel()
        }
        process.after(options.readyTimeout, "ready-timeout")

        var readyAt: Date?
        var pending: (String, [String])?
        lastHold = nil
        var quitRequested = false
        var shutdownRequested = false
        var announcedExit: Int32?
        var announcedQuiet: String?
        relaunchQuiet = nil
        var expectedExit = false
        var teardownForced = false
        var focusAsked = 0
        var focusPending = false
        var waitedLonger = false
        var channelDropped = false
        let dropChannelOn = paths.isolated ? ProcessInfo.processInfo.environment["STELLA_LAUNCHER_TEST_DROP_CHANNEL"] : nil
        let dropChannelForTest = { (on: String) in
            guard !channelDropped, dropChannelOn == on else { return }
            channelDropped = true
            log("supervisor: test: dropping Stella's channel on \(on)")
            process.dropChannel()
        }
        let takeReady = { [self] in
            readyAt = Date()
            setupStartup?.ready = true
            log("supervisor: ready")
            QuietRestart.end("Stella is ready")
            if OpenLinks.waiting { process.events.post(.timer("focus")) }
            if setup.active(.install) {
                setup.end(.install, "done")
                setup.flushLater()
            }
            setup.startReady(version: startVersion, readyFile: paths.startReadyFile)
            if bundleStage {
                if state.current.bundleCommit != nil && state.current.bundleReadyAt == nil {
                    state.update(paths) {
                        if $0.bundleCommit != nil && $0.bundleReadyAt == nil {
                            $0.bundleReadyAt = ISO8601DateFormatter().string(from: Date())
                        }
                    }
                }
                startHydration()
            }
            hold.hide(after: 0.25)
            ui.update(show: .hide) {
                $0.phase = .running
                $0.version = String(spawnedHead.prefix(7))
            }
            process.after(options.stableSeconds, "stable")
            updater.confirmTrial()
            updater.startedSuccessfully()
            if options.selfTest {
                if options.captureDir != nil { ui.captureRunning() }
                process.after(options.captureDir != nil ? max(options.hold, 4) : options.hold, "self-test-quit")
            }
        }
        while let event = process.events.next(until: nil) {
            switch event {
            case let .message(message):
                switch message["op"] as? String {
                case "startup":
                    let phase = message["phase"] as? String
                    if readyAt == nil, pending == nil, announcedExit == nil {
                        let was = setupStartup?.phase
                        setupStartup?.advance(phase)
                        if setupStartup?.phase != was { setup.touch(.start) }
                    }
                    if phase == "host-connected" { dropChannelForTest("host-connected") }
                case "ready":
                    guard readyAt == nil else {
                        log("supervisor: \(child) reported ready again on a new connection")
                        dropChannelForTest("ready")
                        break
                    }
                    guard pending == nil, announcedExit == nil else {
                        log("supervisor: \(child) reported ready after this run was ended; ignored")
                        break
                    }
                    takeReady()
                    dropChannelForTest("ready")
                case "focused":
                    focusPending = false
                case "sign":
                    handleSign(message, process: process, ahead: false)
                case "sign-commit":
                    handleSign(message, process: process, ahead: true)
                case "prepared":
                    adoptPrepared(message)
                case "hold":
                    if let update = UpdateHold(message) {
                        log("supervisor: holding the window for a restart")
                        lastHold = message
                        hold.show(update, giveUpAfter: 30)
                    }
                case "exiting":
                    let code = (message["code"] as? NSNumber)?.int32Value ?? 0
                    announcedExit = code
                    announcedQuiet = QuietRestart.kind(message["quiet"])
                    process.exitAnnounced = true
                    if (message["expected"] as? Bool) == true { expectedExit = true }
                    log("supervisor: \(child) is exiting with \(code)\(announcedQuiet.map { " (quiet: \($0))" } ?? "")")
                    process.after(10, "exit-grace")
                    if expectedExit || code == Launcher.relaunchExitCode { setup.end(.start, nil) }
                case "failed":
                    let reason = (message["reason"] as? String) ?? "unknown"
                    log("supervisor: \(child) reported failure: \(reason)")
                    if pending == nil {
                        setupStartup?.advance("host-connected")
                        setupStartup?.termination = "reported-failure"
                        pending = ("Stella reported a problem: \(reason)", process.output.lastLines)
                        process.terminate()
                    }
                default:
                    log("supervisor: ignored message \(message)")
                }
            case let .timer(name):
                switch name {
                case "start-touch" where readyAt == nil:
                    setup.touch(.start)
                    process.after(SetupReport.startTouchSeconds, "start-touch")
                case "ready-timeout" where readyAt == nil && pending == nil && announcedExit == nil:
                    let waited = Int(options.readyTimeout) * (waitedLonger ? 2 : 1)
                    let status = process.readStatus()
                    let channel = status.channel.isEmpty ? "none" : status.channel
                    log("supervisor: no ready within \(waited)s; channel: \(process.channelSummary()); status file: "
                        + "\(status.phase.isEmpty ? "none" : status.phase) (channel \(channel)\(status.turn ? ", a reply running" : ""))")
                    if status.phase == "ready" || status.phase == "window-painted" || status.turn {
                        log("supervisor: Stella started but nothing arrived on its channel (\(channel)); taking its status file")
                        setupStartup?.advance("host-connected")
                        setupStartup?.advance("window-painted")
                        takeReady()
                    } else if status.phase == "host-connected" && !waitedLonger {
                        log("supervisor: Stella's host is up but not ready yet (channel \(channel)); giving it another \(Int(options.readyTimeout))s")
                        waitedLonger = true
                        setupStartup?.advance("host-connected")
                        process.after(options.readyTimeout, "ready-timeout")
                    } else {
                        setupStartup?.termination = "timeout"
                        pending = ("Stella didn't finish starting within \(waited) seconds.", process.output.lastLines)
                        process.terminate()
                    }
                case "stable" where process.endedAt() != nil || process.isEnding():
                    // Not for a start that has died (its exit is reported once what it left is ended) or that this
                    // launcher is ending: neither is proof it works.
                    process.after(0.2, "stable")
                case "stable" where pending == nil && !spawnedHead.isEmpty:
                    guard let git else { break }
                    do {
                        try git.run(["update-ref", Launcher.knownGoodRef, spawnedHead], cwd: paths.app)
                        log("supervisor: \(Int(options.stableSeconds))s stable; \(Launcher.knownGoodRef) = \(spawnedHead.prefix(12))")
                    } catch {
                        log("supervisor: could not mark known-good: \(error)")
                    }
                case "stable" where pending == nil && spawnedHead.isEmpty && spawnedBundle != nil:
                    markBundleKnownGood(spawnedBundle ?? "")
                case "self-test-quit" where hydrationRunning && !quitDuringSetupTest:
                    process.after(0.5, "self-test-quit")
                case "self-test-quit", "shutdown":
                    if name == "shutdown" { shutdownRequested = true }
                    log("supervisor: \(name == "shutdown" ? "Shut down" : "self-test") asks \(child) to quit")
                    quitRequested = true
                    process.send(["op": "quit"])
                    process.after(30, "quit-timeout")
                case "focus" where readyAt != nil && pending == nil:
                    focusAsked += 1
                    focusPending = true
                    if let link = OpenLinks.next() {
                        process.send(["op": "focus", "url": link])
                        if OpenLinks.waiting { process.events.post(.timer("focus")) }
                    } else {
                        process.send(["op": "focus"])
                    }
                    process.after(1.5, "focus-timeout-\(focusAsked)")
                case let name where name.hasPrefix("focus-timeout-"):
                    guard focusPending, name == "focus-timeout-\(focusAsked)" else { break }
                    focusPending = false
                    log("supervisor: \(child) didn't come forward; showing the launcher window")
                    ui.update(show: .front) { _ in }
                case "quit-timeout" where announcedExit == nil:
                    log("supervisor: \(child) did not quit in time; terminating")
                    process.terminate()
                case "exit-grace":
                    log("supervisor: \(child)'s teardown is still running 10s after it announced its exit; terminating")
                    teardownForced = true
                    process.terminate()
                default:
                    break
                }
            case let .exited(code, signal):
                if !process.drainOutputAfterExit() {
                    log("supervisor: \(child)'s output pipe is still held open by processes it started")
                }
                let output = process.output.lastLines
                let detail = signal != 0 ? "signal \(signal)" : "exit \(code)"
                log("supervisor: \(child) exited (\(detail))")
                if shutdownRequested {
                    if !(announcedExit == 0 || (announcedExit == nil && signal == 0 && code == 0)) {
                        log("supervisor: \(child) didn't quit cleanly when shut down (\(detail)); quitting anyway")
                    }
                    if setup.active(.start) {
                        if announcedExit != nil { setupStartup?.advance("host-connected") }
                        setupStartup?.termination = SetupStartup.exitBucket(code: announcedExit ?? (signal == 0 ? code : -1),
                                                                             signal: announcedExit != nil ? 0 : signal)
                        setup.end(.start, "abandoned", startup: setupStartup)
                    }
                    return .quit
                }
                if let pending { return .failed(pending.0, output) }
                if let announcedExit, teardownForced {
                    log("supervisor: \(child)'s teardown did not finish; its announced exit \(announcedExit) stands but cleanup is incomplete")
                }
                let code = announcedExit ?? (signal == 0 ? code : -1)
                let signal = announcedExit != nil ? 0 : signal
                if announcedExit != nil { setupStartup?.advance("host-connected") }
                setupStartup?.termination = SetupStartup.exitBucket(code: code, signal: signal)
                if signal == 0 && code == Launcher.relaunchExitCode {
                    relaunchQuiet = announcedExit != nil ? announcedQuiet : nil
                    return .relaunch
                }
                if quitRequested && !(signal == 0 && code == 0) {
                    return .failed("Stella didn't quit cleanly when asked (\(detail)).", output)
                }
                if signal == 0 && code == 0 {
                    if readyAt == nil && options.selfTest {
                        return .failed("Stella quit before it finished starting.", output)
                    }
                    if readyAt == nil && !quitRequested && !expectedExit { return .quitBeforeReady(output) }
                    return .quit
                }
                guard let readyAt else {
                    return .failed("Stella stopped before it finished starting (\(detail)).", output)
                }
                return .crashed(sinceReady: (process.endedAt() ?? Date()).timeIntervalSince(readyAt), detail: detail, output: output)
            }
        }
        return .failed("Lost track of Stella.", [])
    }

    private func adoptPrepared(_ message: [String: Any]) {
        var noted: [String] = []
        var lockHash: String?
        var preparedHead: String?
        if let hash = message["lockHash"] as? String,
           let actual = try? sha256File(paths.app.appendingPathComponent("bun.lock")),
           actual == hash {
            lockHash = actual
            noted.append("dependencies for lock \(actual.prefix(12))")
        }
        if let head = message["head"] as? String,
           let actual = try? git?.run(["rev-parse", "HEAD"], cwd: paths.app),
           actual == head {
            preparedHead = actual
            noted.append("setup for \(actual.prefix(12))")
        }
        guard !noted.isEmpty else { return }
        state.update(paths) {
            if let lockHash { $0.bunLockHash = lockHash }
            if let preparedHead { $0.preparedHead = preparedHead }
        }
        log("supervisor: Stella prepared \(noted.joined(separator: " and "))")
    }

    private func handleSign(_ message: [String: Any], process: ElectronProcess, ahead: Bool) {
        let id = message["id"] ?? NSNull()
        do {
            guard let git, let signer else { throw LauncherError("git is not set up yet.") }
            let commit = message["commit"] as? String
            let head = ahead
                ? try signer.signCommit(git: git, app: paths.app, commit: commit ?? "")
                : try signer.signHead(git: git, app: paths.app, expected: commit)
            if !ahead { state.forgetDepsIfLockMoved(paths) }
            process.send(["op": "sign-result", "id": id, "ok": true, "commit": head])
        } catch {
            log("signing: refused: \(error)")
            process.send(["op": "sign-result", "id": id, "ok": false, "error": "\(error)"])
        }
    }

    private func hasKnownGood() -> Bool {
        guard let git else { return false }
        return (try? git.raw(["rev-parse", "--verify", "--quiet", "\(Launcher.knownGoodRef)^{commit}"], cwd: paths.app).code) == 0
    }

    private func showOutsideChanges(_ changes: OutsideChanges) {
        hold.hide(after: 0)
        let facts = installFacts()
        ui.update(show: .front) {
            $0.phase = .changed
            $0.changes = changes.files
            $0.changesRoot = self.paths.app
            $0.hasKnownGood = facts.hasKnownGood
            $0.version = facts.version
        }
        ui.capture("changes.png", after: 0.6)
        if options.selfTest {
            log("launcher: self-test found files changed outside Stella")
            ui.perform("close", after: 1.5)
        }
    }

    private func acceptOutsideChanges() throws {
        guard let seen = outsideChanges else { return }
        outsideChanges = nil
        let (git, signer) = try tools()
        _ = try signer.acceptOutsideChanges(seen, git: git, app: paths.app)
    }

    private func recover(reason: String, output: [String], kind: FailureKind = .start, title: String = "") {
        recoveryCount += 1
        hold.hide(after: 0)
        log("launcher: failure: \(reason)")
        lastFailure = (reason, output)
        let facts = installFacts()
        let canRepair = kind == .start && !repairUsed && facts.version != ""
        let undoBesideRetry = kind == .setupDownload && knownGoodStartsOffline()
        if undoBesideRetry { log("recovery: the last working version is all here; offering Undo beside Try again") }
        ui.update(show: .front) {
            $0.phase = .failed
            $0.title = kind == .download ? "Couldn’t download Stella"
                : kind == .setupDownload ? "Couldn’t finish downloading Stella" : title
            $0.offerRecovery = kind == .start
            $0.undoBesideRetry = undoBesideRetry
            $0.canRepair = canRepair
            $0.reason = reason
            $0.output = output
            $0.hasKnownGood = facts.hasKnownGood
            $0.version = facts.version
        }
        ui.capture("recovery-\(recoveryCount).png", after: 0.5)
        guard options.selfTest else { return }
        if let choice = options.recoveryChoice, recoveryCount == 1 {
            switch choice {
            case .returnToKnownGood: ui.perform(facts.hasKnownGood ? "return" : "reinstall", after: 2)
            case .repair: ui.perform(canRepair ? "repair" : "close", after: 2)
            case .reinstall: ui.perform("reinstall", after: 2)
            case .retry: ui.perform("start", after: 2)
            case .quit: ui.perform("close", after: 2)
            }
        } else {
            log("launcher: self-test failed: \(reason)")
            ui.perform("close", after: 1.5)
        }
    }

    private var lastFailure: (reason: String, output: [String])?

    private func repair() -> (reason: String, output: [String], title: String)? {
        repairUsed = true
        let fail = { (message: String) -> (reason: String, output: [String], title: String) in
            log("repair: \(message)")
            return (message, [], "Repair didn’t work")
        }
        let fm = FileManager.default
        let work = paths.root.appendingPathComponent("repair")
        let git: GitTool, signer: TreeSigner, bunBin: URL
        do {
            (git, signer) = try tools()
            if let known = bun?.bin ?? runtimes?.bunBin {
                bunBin = known
            } else {
                bunBin = try Install.ensureBun(paths: paths, baseEnv: baseEnvironment(), localBun: options.localBun, progress: { _ in }).0
            }
            try fm.createDirectory(at: work, withIntermediateDirectories: true)
        } catch {
            return fail("Repair couldn’t set itself up: \(error)")
        }
        let app = paths.app
        let knownGood = hasKnownGood() ? ((try? git.run(["rev-parse", Launcher.knownGoodRef], cwd: app)) ?? "") : ""
        let script = work.appendingPathComponent("launcher-repair.mjs")
        var source = ""
        for ref in [knownGood, "HEAD"] where !ref.isEmpty {
            if let text = try? git.run(["show", "\(ref):packages/desktop/scripts/launcher-repair.mjs"], cwd: app), !text.isEmpty {
                source = ref == "HEAD" ? "HEAD" : String(ref.prefix(12))
                try? Data((text + "\n").utf8).write(to: script)
                break
            }
        }
        guard !source.isEmpty else { return fail("This version of Stella can’t repair itself.") }
        let failureFile = work.appendingPathComponent("failure.txt")
        let failureText = ([lastFailure?.reason ?? ""] + ["", "Output:"] + (lastFailure?.output ?? [])).joined(separator: "\n")
        try? Data(failureText.utf8).write(to: failureFile)
        let resultFile = work.appendingPathComponent("result.json")
        try? fm.removeItem(at: resultFile)
        let userData = paths.isolated
            ? paths.isolatedUserData
            : fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent(ElectronIdentity.appName)
        let electron = electronEnvironment()
        let dataDir = electron["STELLA_DATA_DIR"].flatMap { $0.isEmpty ? nil : $0 }
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent(".stella").path
        var env = baseEnvironment()
        for (key, value) in git.runtimeEnv { env[key] = value }
        if let server = electron["STELLA_LAUNCHER_SERVER_ID"] { env["STELLA_LAUNCHER_SERVER_ID"] = server }
        let timeout = Options.seconds("STELLA_LAUNCHER_REPAIR_SECONDS", 600)
        let args = [script.path, "--app", app.path, "--data-dir", dataDir, "--user-data", userData.path,
                    "--work", work.path, "--failure", failureFile.path, "--log", paths.electronLog.path,
                    "--known-good", knownGood, "--backend", backend, "--timeout", String(Int(timeout)),
                    "--result", resultFile.path]
        log("repair: running the repair from \(source) (\(Int(timeout))s)")
        let started = Date()
        do {
            _ = try Shell.run(bunBin.path, args, cwd: app, env: env,
                              outputFile: paths.logs.appendingPathComponent("repair.log"), timeout: timeout + 60)
        } catch {
            return fail("Repair ran out of time.")
        }
        guard let data = try? Data(contentsOf: resultFile),
              let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return fail("Repair stopped without an answer.") }
        let message = (result["message"] as? String) ?? ""
        log("repair: \(result["route"] as? String ?? "?") finished in \(Int(Date().timeIntervalSince(started)))s: \(message)")
        guard result["ok"] as? Bool == true else { return fail(message.isEmpty ? "Repair couldn’t fix it." : message) }
        do {
            try signer.signHead(git: git, app: app, expected: nil)
        } catch {
            return fail("Repair couldn’t save its fix: \(error)")
        }
        repaired = true
        return nil
    }

    private func takePublishedEngineVersion(git: GitTool, signer: TreeSigner) {
        guard options.engine == nil, options.engineBin == nil,
              FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) else { return }
        sharedHost(git, signer).call { sk_take_published_engine_version($0) }
    }

    private func knownGoodStartsOffline() -> Bool {
        guard let git, let signer, hasKnownGood(),
              let known = try? git.run(["rev-parse", "\(Launcher.knownGoodRef)^{tree}"], cwd: paths.app),
              let head = try? git.run(["rev-parse", "HEAD^{tree}"], cwd: paths.app), known != head,
              let pinned = sharedHost(git, signer).call({ sk_pinned_engine($0, Launcher.knownGoodRef) }) else { return false }
        let version = String(cString: pinned)
        free(pinned)
        let fm = FileManager.default, dir = paths.runtimes.appendingPathComponent("stella-engine-\(version)")
        if fm.isExecutableFile(atPath: dir.appendingPathComponent("stella-engine").path) { return true }
        let apps = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
        return apps.contains { fm.isExecutableFile(atPath: dir.appendingPathComponent("\($0)/Contents/MacOS/stella-engine").path) }
    }

    private func recoverStartFailure() -> Bool {
        guard FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path),
              let (git, signer) = try? tools() else { return false }
        let ran = engine?.version
        return sharedHost(git, signer).call { sk_recover_start_failure($0, ran) } == 1
    }

    private func noteReturnedFrom(_ git: GitTool, head: String) {
        guard let dir = try? git.run(["rev-parse", "--absolute-git-dir"], cwd: paths.app), dir.hasPrefix("/") else {
            log("recovery: could not find the git dir for \(SetupStartup.returnedFromNote)")
            return
        }
        let file = URL(fileURLWithPath: dir).appendingPathComponent(SetupStartup.returnedFromNote)
        do { try SetupStartup.note(setupStartup, commit: head).write(to: file, atomically: true, encoding: .utf8) } catch {
            log("recovery: could not write \(file.path): \(error)")
        }
    }

    private func sharedHost(_ git: GitTool, _ signer: TreeSigner) -> SharedHost {
        let host = SharedHost(git: git, signer: signer, app: paths.app)
        host.progress = { text, _, _ in self.status(text) }
        host.fetchPublished = { try self.fetchPublished(git) }
        host.noteReturnedFrom = { head in self.noteReturnedFrom(git, head: head) }
        host.forgetDeps = { self.state.forgetDeps(self.paths) }
        host.root = paths.root
        host.hasKnownGood = { self.hasKnownGood() }
        host.takePublished = { tip in try self.takePublished(git, tip: tip) }
        host.knownGoodAllowed = { commit in
            AppRelease.knownGoodAllowed(git: git, commit: commit, branch: self.options.sourceRef ?? UpstreamChannel.followed,
                                        paths: self.paths)
        }
        host.goBack = { automatic in try self.returnToKnownGood(automatic: automatic) }
        host.restoring = { text, from, to in
            self.ui.update {
                $0.phase = .starting
                $0.status = text
                $0.progress = from
                $0.progressTo = to
            }
        }
        return host
    }

    @discardableResult
    private func returnToKnownGood(automatic: Bool) throws -> Bool {
        let (git, signer) = try tools()
        guard hasKnownGood() else {
            try reinstall()
            return true
        }
        let host = sharedHost(git, signer)
        let rc = host.call { sk_return_to_known_good($0, automatic ? 1 : 0) }
        if rc < 0 { throw LauncherError(host.error) }
        return rc == 0
    }

    private func refCommit(_ git: GitTool, _ ref: String) -> String? {
        guard let result = try? git.raw(["rev-parse", "--verify", "--quiet", "\(ref)^{commit}"], cwd: paths.app),
              result.code == 0 else { return nil }
        let commit = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return commit.isEmpty ? nil : commit
    }

    private func excludeMergeTemps(_ git: GitTool) {
        let line = "/.merge_file_??????"
        do {
            let printed = try git.run(["rev-parse", "--git-path", "info/exclude"], cwd: paths.app)
            let url = URL(fileURLWithPath: printed, relativeTo: paths.app).standardizedFileURL
            let text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
            if text.split(whereSeparator: \.isNewline).contains(where: { $0.trimmingCharacters(in: .whitespaces) == line }) {
                return
            }
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let joined = text + (text.isEmpty || text.hasSuffix("\n") ? "" : "\n") + line + "\n"
            try Data(joined.utf8).write(to: url, options: .atomic)
        } catch {
            log("verify: could not exclude git's merge copies: \(error)")
        }
    }

    private func fetchPublished(_ git: GitTool) throws -> String {
        let app = paths.app
        let upstream = "refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)"
        let candidate = "refs/stella/published-candidate"
        let gitDir = app.appendingPathComponent(".git")
        let branch: String
        switch source {
        case let .explicit(location, ref):
            try git.run(["fetch", "--quiet", "--no-tags", location, "+\(ref ?? "HEAD"):\(candidate)"], cwd: app)
            if AppRelease.on {
                try AppRelease.fetchNotes(git: git, gitDir: gitDir, target: location, url: location, env: [:], cwd: app)
            }
            branch = ref ?? UpstreamChannel.followed
        case let .upstream(backend):
            let access = try Install.bootstrapAccess(backend: backend)
            let auth = [
                "GIT_CONFIG_COUNT": "2",
                "GIT_CONFIG_KEY_0": "http.extraHeader",
                "GIT_CONFIG_VALUE_0": "Authorization: Bearer \(access.token)",
                "GIT_CONFIG_KEY_1": "protocol.version",
                "GIT_CONFIG_VALUE_1": "1",
            ]
            branch = try UpstreamChannel.withFallback { branch -> String in
                try git.run(["fetch", "--quiet", "--no-tags", access.remote, "+refs/heads/\(branch):\(candidate)"],
                            cwd: app, extraEnv: auth)
                return branch
            }
            if AppRelease.on {
                try AppRelease.fetchNotes(git: git, gitDir: gitDir, target: access.remote, url: access.remote, env: auth, cwd: app)
            }
        }
        let tip = try git.run(["rev-parse", "--verify", "\(candidate)^{commit}"], cwd: app)
        do {
            let verdict = try AppRelease.checkCommit(git: git, gitDir: gitDir, commit: tip, branch: branch, paths: paths, cwd: app)
            try AppRelease.admit(commit: tip, branch: branch, verdict: verdict, kind: AppRelease.sourceKind, apply: false,
                                 git: git, paths: paths)
            publishedChecked = (tip, branch, verdict)
        } catch {
            log("release: not taking the published \(tip.prefix(12)): \(error)")
            throw error
        }
        try git.run(["update-ref", upstream, tip], cwd: app)
        return tip
    }

    private var publishedChecked: (tip: String, branch: String, verdict: AppRelease.Verdict)?

    /// Raises the shared record to the published tip fetchPublished checked, before the checkout moves onto it.
    private func takePublished(_ git: GitTool, tip: String) throws {
        guard let checked = publishedChecked, checked.tip == tip else {
            throw LauncherError("The published \(tip.prefix(12)) was not checked.")
        }
        try AppRelease.admit(commit: tip, branch: checked.branch, verdict: checked.verdict, kind: AppRelease.sourceKind,
                             apply: true, git: git, paths: paths)
    }

    private func pullForwardAfterFailure() -> Bool {
        guard let git, let signer,
              FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) else { return false }
        return sharedHost(git, signer).call { sk_pull_forward_after_failure($0) } == 1
    }

    private func healReturnedVersion(git: GitTool, signer: TreeSigner) throws {
        let host = sharedHost(git, signer)
        if host.call({ sk_heal_returned_version($0) }) < 0 { throw LauncherError(host.error) }
    }

    private func reinstall() throws {
        waitForHydration(abandoningWait: true)
        retireHydration()
        let fm = FileManager.default
        if fm.fileExists(atPath: paths.app.path) {
            let stamp = Int(Date().timeIntervalSince1970)
            let aside = paths.root.appendingPathComponent("app.previous-\(stamp)")
            try fm.moveItem(at: paths.app, to: aside)
            log("recovery: moved the old checkout to \(aside.path)")
        }
        bundleStage = false
        engine = nil
        runtimes = nil
        state.replace(LauncherState())
        state.update(paths) { _ in }
        log("recovery: installing again from the start")
    }
}
