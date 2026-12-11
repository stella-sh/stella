import AppKit
import Darwin
import Foundation
import LauncherUI

struct Options {
    var selfTest = false
    var startNow = false
    var showWindow = false
    /// The window with its Start, rollback and reinstall controls instead of starting Stella.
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
    static let knownGoodRef = "refs/stella/known-good"
    /// What going back to the last working version left (the version that broke).
    static let returnedFromRef = "refs/stella/returned-from"
    /// The newest "Return to the last working version" commit already brought back.
    static let healedReturnRef = "refs/stella/healed-return"

    private let options: Options
    private var paths: LauncherPaths
    let ui: LauncherWindow
    private let commands = EventQueue<LauncherCommand>()
    private let hold = HoldWindow()
    private let updater: LauncherUpdater
    private var lastHold: [String: Any]?
    /// The coming start is the one a launcher handing over to this one asked for (--start).
    private var handedOverStart = false
    /// The update hold Stella left for its relaunch, for a launcher that takes over.
    private var restartHold: [String: Any]?
    private let state: StateStore
    /// Hydration's thread sets git and the signer while the launcher's may read them.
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
    /// Bun before git is there (a first install's app bundle).
    private var bun: (bin: URL, version: String)?
    /// Stella runs from a first install's app bundle this session: git and the
    /// packages come in behind it (hydrate).
    private var bundleStage = false
    private let hydrationLock = NSLock()
    private var hydrating = false
    private var hydrationFinished = false
    private var hydrationStepName = "pending"
    /// Hydration is waiting out a failure (hydrationLock): .network writes waitingForConnection.
    private var hydrationWait: RetryKind?
    /// Asked to stop waiting (hydrationLock): a quit, a relaunch, a reinstall or another server
    /// doesn't wait for a connection that isn't there; the next start carries on from what is here.
    private var hydrationAbandon = false
    /// This hydration signed its checkout: a try after that only installs the packages.
    private var hydrationSigned = false
    /// Quit chosen while setup before the window waits for the connection (setupLock).
    private let setupLock = NSLock()
    private var setupStopped = false
    private var engine: (bin: URL, version: String)?
    private var setupStartup: SetupStartup?
    // Provenance only for a bundle this run took from the default published channel.
    private var setupPublishedBundle = false
    private var recoveryCount = 0
    /// Repair runs once per launcher run.
    private var repairUsed = false
    /// Set when a repair saved a fix: a failure after it reads "still".
    private var repaired = false
    private var identityRetry: String?
    /// Early crashes (before the run was stable) in a row of one version on one engine. Counted
    /// however long each start took: a version that is slow to become ready and crashes before it
    /// is stable must still reach recovery. A stable run, another version or engine, or a recovery
    /// step starts the count again.
    private var earlyCrashes = SkEarlyCrashes()
    private var outsideChanges: OutsideChanges?
    private(set) var current: ElectronProcess?
    /// How a new install's setup ends, for Stella's anonymous counts.
    private lazy var setup = SetupReport(paths: paths, selfHosted: { [weak self] in
        guard let self else { return false }
        return self.paths.server != nil && self.options.backend == nil
    })
    /// Set while a launcher whose Stella quit finishes hydrating; Stella opened again meanwhile starts it again.
    private let finishLock = NSLock()
    private var finishingSetup = false
    private var reopenedDuringSetup = false

    init(options: Options, paths: LauncherPaths) {
        self.options = options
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
        ui.onCommand = { [commands] in commands.post($0) }
        ui.onShutdown = { [weak self] in self?.current?.events.post(.timer("shutdown")) }
        ui.onStopWaiting = { [weak self] in self?.stopSetupWait() }
        updater.start()
        setup.noteAbandoned()
        let facts = installFacts()
        // Opening Stella starts it: the window stays hidden unless there is something to show
        // (a first install, an update or install step, a failure), or --recovery asks for it.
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
            // A version that can't start can't update itself: a newer published version is
            // tried before anything is asked.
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

    /// Opening Stella while it runs brings Stella forward instead of this window. Activating it
    /// isn't enough when its window was closed (Stella keeps running in the menu bar), so it is
    /// also asked to open its window, as Linux and Windows do; a Stella that doesn't answer
    /// within 1.5s gets this window instead.
    /// A launcher on trial that didn't get Stella ready leaves Stella to the installed launcher
    /// that started it, which refuses this version.
    private func giveUpTrial(_ why: String) {
        guard LauncherTrial.pending else { return }
        log("launcher: on trial, \(why); leaving Stella to the installed launcher")
        setup.flush()
        exit(3)
    }

    /// stella:// links the system opened the launcher with: to the launcher on trial if one is,
    /// else they wait for Stella, which gets them now if it is ready (the next start otherwise).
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

    /// A link waits: a ready Stella takes it with the focus, as a reopen.
    func linkWaiting() {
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
        let process = current
        ui.reopen {
            // Holding Option opens the launcher's own window (Shut down, recovery) instead.
            guard !NSEvent.modifierFlags.contains(.option),
                  let process, let app = NSRunningApplication(processIdentifier: process.pid) else { return false }
            log("launcher: reopened while Stella runs; bringing Stella forward")
            process.events.post(.timer("focus"))
            return app.activate(options: [.activateAllWindows])
        }
    }

    /// quiet: the start that opening Stella makes by itself. A launcher update already
    /// downloaded takes over; a check still running is left for the next start rather than
    /// shown or waited on.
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
        /// Setup's downloads gave up waiting (SetupGaveUp): Try again only.
        case setupDownload
        case outsideChanges
    }

    private struct OutsideChangesFound: Error {
        let changes: OutsideChanges
    }

    /// Before each start of Stella other than Start in the window (updateBeforeStart): an
    /// update's relaunch, a crash restart, or the --start a launcher handing over to this one
    /// asked for. A launcher staged since this one started takes over, so a launcher that runs
    /// for weeks still moves on; a check still running right after a handover gets 1.5 s to
    /// finish; a version of Stella that needs a newer launcher than this one gets it first when
    /// one is published.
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

    /// launcher.json "minimumLauncher": the oldest launcher this version of Stella runs right
    /// with (0 when it doesn't say).
    private func launcherMinimum() -> Int {
        let manifest = paths.app.appendingPathComponent("packages/desktop/launcher.json")
        guard let data = try? Data(contentsOf: manifest),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let minimum = (json["minimumLauncher"] as? NSNumber)?.intValue, minimum > 0
        else { return 0 }
        return minimum
    }

    private func launch() -> (reason: String, output: [String], kind: FailureKind)? {
        // A relaunch or crash restart goes round again; a start after a recovery choice doesn't count.
        var restart = handedOverStart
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
                        // Nobody asked it to quit and nothing else can be tried: a Stella that
                        // can't start. Exiting here left nothing on screen at all, so it is a
                        // failure: the window says what happened, with Stella's last output.
                        return ("Stella quit before it finished starting.", output, .start)
                    }
                    sk_early_crashes_reset(&earlyCrashes)
                case .relaunch:
                    log("launcher: relaunch requested")
                    restartHold = lastHold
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
                // No version of Stella fixes a connection or a damaged download: say which it is,
                // keep what was downloaded, and offer Try again.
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

    /// prepareForLaunch, with a failure worth trying again (RetryableError) waited out in the
    /// window ("Waiting for your connection…", or "Retrying Stella’s download…" for a download
    /// that came back missing or damaged) and tried again from what is already here. Recovery
    /// only once the connection makes no progress for STELLA_LAUNCHER_NET_WAIT_SECONDS (600 s),
    /// or a download is still missing or damaged after NetWait.bundleTries.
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

    /// The window was closed (or Stella quit from its menu) while setup waited.
    private func stopSetupWait() {
        log("ui: closed while setup waits; stopping it")
        setupLock.lock(); setupStopped = true; setupLock.unlock()
    }

    /// What the install has to show for itself: bytes downloaded, runtimes and partial downloads,
    /// hydration's fetched objects, the app folder, its checkout and packages. Any change between
    /// two failures is progress (NetWait).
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
        // A first-install hydration works in this install's folder, state and signing: it finishes
        // here before anything names the other install, and its finished job goes with this install.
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
        // A relaunch while hydration still installs the packages waits for it, rather than
        // installing them beside it. First: until hydration places .git the app folder still
        // reads as the bundle, and Stella started from it then finds the half-installed packages.
        // Before the server file is read: a switch to another install (a self-hosted server) must
        // not start while this install's hydration still signs, saves and installs in it.
        if hydrationRunning {
            log("launcher: first-install setup is still running; waiting for it before starting Stella")
            // Not for a connection that isn't there: hydration stops waiting for it, and this
            // start picks up where it left off.
            waitForHydration(abandoningWait: true)
        }
        followServerFile()
        let gitDir = paths.app.appendingPathComponent(".git")
        // Hydration moves its checkout into place, then signs it and only then forgets the
        // bundle's commit: a launcher stopped in between (killed, logged out, shut down) leaves a
        // checkout it never signed, which would read as changed outside Stella. Hydration sets
        // it up again instead.
        if state.current.bundleCommit != nil, !hydrationStarted, fm.fileExists(atPath: gitDir.path),
           fm.fileExists(atPath: paths.app.path) {
            log("hydrate: an earlier hydration stopped before signing its checkout; hydrating again")
            try? fm.removeItem(at: gitDir)
        }
        let firstInstall = !fm.fileExists(atPath: gitDir.path)
        // A first install, or trying one again after it failed: counted until Stella is ready.
        if firstInstall && (!fm.fileExists(atPath: paths.app.path) || setup.installFailed) {
            setup.begin(.install, step: "bootstrap")
        }
        if firstInstall {
            try fm.createDirectory(at: paths.runtimes, withIntermediateDirectories: true)
            try fm.createDirectory(at: paths.logs, withIntermediateDirectories: true)
            Install.prefetchBun(paths: paths, baseEnv: baseEnvironment(), localBun: options.localBun)
        }

        // An app folder without a checkout or a recorded bundle is a first install's unpacked
        // bundle whose launcher stopped before it was recorded: set aside, and installed again.
        if firstInstall && fm.fileExists(atPath: paths.app.path) && state.current.bundleCommit == nil && !hydrationStarted {
            let aside = paths.app.deletingLastPathComponent()
                .appendingPathComponent("app.unfinished-\(Int(Date().timeIntervalSince1970))")
            try fm.moveItem(at: paths.app, to: aside)
            log("install: \(paths.app.path) was never finished; moved it to \(aside.path)")
        }

        if firstInstall && !fm.fileExists(atPath: paths.app.path) && !electronForced {
            // A first install comes from the app bundle. It clones only where there is none for this
            // Mac: an explicit source, Electron chosen by hand, a backend other than Stella's own that
            // offers none, or a manifest that has no bundle for this platform. Any other failure
            // (the connection, a manifest or archive missing or damaged) is tried again, never
            // thrown over for a clone: that is minutes slower and asks the same servers.
            var manifest = Options.nonEmpty("STELLA_LAUNCHER_BUNDLE_MANIFEST")
            let publishedManifest = manifest == nil && options.source == nil && options.backend == nil && paths.server == nil
            if manifest == nil && options.source == nil {
                setup.step("bootstrap")
                manifest = try Install.bootstrapAccess(backend: backend, setup: true).bundleManifest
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
                    paths: paths, manifest: manifest, prefetchEngine: options.engineBin == nil, progress: status)
                if case let .installed(bundle) = result {
                    setupPublishedBundle = publishedManifest
                    var fresh = LauncherState()
                    fresh.installedAt = ISO8601DateFormatter().string(from: Date())
                    fresh.bundleCommit = bundle.commit
                    fresh.bundleHistory = bundle.history?.ref
                    fresh.bundleHistorySha256 = bundle.history?.sha256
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
                // Rune opens from the bundle; hydration follows once it is up.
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
            // Electron needs the packages: hydrate before the window.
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

        // Stella's own move of the checkout, cut short, is settled first: never shown as a change made
        // outside Stella, never kept as a mix of two versions.
        InterruptedMove.settle(git: git, signer: signer, app: paths.app)
        excludeMergeTemps(git)
        if let changes = try signer.outsideChanges(git: git, app: paths.app) {
            log("verify: \(changes.files.count) file(s) changed outside Stella since the last signed version (HEAD \(changes.head.prefix(12)), tree \(changes.tree.prefix(12)))")
            throw OutsideChangesFound(changes: changes)
        }
        log("verify: HEAD signed and clean")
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

    /// Electron chosen by hand (--engine or the environment): a first install then clones, since the
    /// app bundle is for Rune.
    private var electronForced: Bool {
        if sourceIsRuneOnly { return false }
        return options.engine.map { $0 != "rune" } ?? false
    }

    // MARK: - Hydration (stage 2 of a first install from an app bundle)
    //
    // Stage 1 (prepareForLaunch, before the window): download the app bundle while Bun
    // downloads, unpack it, fetch the engine and start Stella. Stage 2 (hydrate, once Stella is
    // ready): check the same commit out in place, sign it, install the packages and prepare the
    // install, then mark hydration.json done; what in Stella needs git or the packages waits on
    // that file meanwhile (packages/node-shared/integrations/app-hydration.ts). Without a bundle
    // (none offered, Electron forced, any step failing) a first install clones and installs
    // before the window, as before.

    private var hydrationStarted: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrating
    }

    /// Self-tests: Stella quits as soon as it is ready, hydration or not
    /// (STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP=1), to prove the launcher finishes it.
    private var quitDuringSetupTest: Bool {
        options.selfTest && ProcessInfo.processInfo.environment["STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP"] == "1"
    }

    /// Stella quit while hydration still runs: finish it before exiting, so a short first session
    /// doesn't leave the install half set up (and set up again from the start next time). True
    /// when Stella was opened again meanwhile.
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
            // Nor for a connection that isn't there: the launcher goes now, and the next start
            // carries on from what hydration already has.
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

    /// Hydration is waiting out a failure, not working.
    private var hydrationWaiting: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrating && !hydrationFinished && hydrationWait != nil
    }

    /// Waits for a running hydration to finish; with abandoningWait, one that is only waiting for
    /// the connection is asked to stop instead (it does within a quarter second).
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
        // Still running, held up by the connection (app-hydration.ts): what waits on hydration
        // can say so instead of looking stuck.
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

    /// Forgets a finished hydration job, so the next app bundle (another install's, or this one's after
    /// a reinstall) hydrates instead of reading as already done.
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
            // Stella is open meanwhile and waits on hydration.json only for what needs git or the
            // packages, so the connection gets longer here than before the window. Stella isn't
            // restarted: hydration waits, says so in hydration.json, and carries on from what
            // it already fetched.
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
                // The next start (or Stella's) carries on from what is here.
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
            hydrationFinished = true
            hydrationLock.unlock()
        }
        // Default, not utility (Shell.run passes it on): utility keeps git and bun on the
        // efficiency cores with throttled I/O, so any other load on the Mac stretched a 3 s
        // hydration to 35 s (and the old fetch path's checkout from 0.3 to 10 s).
        thread.qualityOfService = .default
        thread.start()
    }

    private var hydrationAbandonRequested: Bool {
        hydrationLock.lock()
        defer { hydrationLock.unlock() }
        return hydrationAbandon
    }

    /// Stage 2: the git checkout of the bundle's commit, its signature, the packages.
    private func hydrate(rune: Bool) throws {
        let fm = FileManager.default
        let app = paths.app
        let finalDir = app.appendingPathComponent(".git")
        // Trying again after this hydration signed its checkout: only the packages are left.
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
        // What the connection cut off is kept: the next try fetches only what is missing.
        var keepFetched = false
        defer {
            if !succeeded {
                if !keepFetched { try? fm.removeItem(at: hydrateDir) }
                // An unsigned checkout would read as changed outside Stella.
                if placed { try? fm.removeItem(at: finalDir) }
            }
        }
        do {

        hydrationStep("git")
        // The packages install while git checks the commit out: neither needs the other
        // (prepare-install, which reads HEAD, runs once both are done).
        let packagesBeside = DispatchGroup()
        if let bun {
            packagesBeside.enter()
            // Taken here: tools() below sets the git it reads.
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
        // What an earlier try fetched before the connection dropped is used again.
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
        // The upstream's branch lands on the local name the published version is read from, unless
        // a source ref was named.
        let named = options.sourceRef
        let localRef = { (branch: String) in "refs/remotes/\(upstream)/\(named == nil ? main : branch)" }
        let haveCommit = (try? git.raw(gd + ["cat-file", "-e", "\(commit)^{commit}"], cwd: app).code) == 0
        if haveCommit || hydrateHistory(git: git, gitDir: hydrateDir, commit: commit) {
            // The upstream's branch as of the bundle; Stella fetches what came after.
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
            // The branch moved past the bundle's commit without keeping it: ask for it by name.
            try git.runNet(gd + ["fetch", "-q", "--no-tags", upstream, commit], cwd: app, extraEnv: auth, url: remote)
        }
        _ = try hgit(["update-ref", "refs/heads/\(main)", commit])
        _ = try hgit(["config", "branch.\(main).remote", upstream])
        _ = try hgit(["config", "branch.\(main).merge", "refs/heads/\(main)"])
        // The index from the commit, against the files already there.
        _ = try hgit(["reset", "-q"])
        let changed = try hgit(["status", "--porcelain=v1", "--untracked-files=no"])
        guard changed.isEmpty else {
            throw LauncherError("The app bundle differs from \(commit.prefix(12)): \(changed.prefix(300))")
        }
        try fm.moveItem(at: hydrateDir, to: finalDir)
        placed = true
        // init with --work-tree records it; a clone does not.
        _ = try? git.raw(["config", "--unset", "core.worktree"], cwd: app)

        hydrationStep("sign")
        try signer.signHead(git: git, app: app, expected: commit)
        // A signed checkout: from here on the launcher treats it as installed,
        // and installs what is missing before the window if this run stops.
        state.update(paths) {
            $0.bundleCommit = nil
            $0.bundleHistory = nil
            $0.bundleHistorySha256 = nil
        }
        placed = false
        hydrationSigned = true
        // The history pack's download, kept in case the connection cut it off, is done with.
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

    /// Hydration's last step: the packages (waiting for the ones installing beside git), then
    /// prepare-install.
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

    /// The bundle's history from the CDN, one pack indexed into gitDir: what the upstream fetch
    /// gets, without waiting on it (Artifacts serves a fresh fetch at ~1.5 MB/s, ~50 s for
    /// Stella's history; the pack is a third of the size from the CDN). True once gitDir holds
    /// the commit.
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
                // Downloaded beside the runtimes, not into the checkout: what the connection cut off
                // resumes next time, and never lies in .git as a stray file.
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

    /// A source without the Electron app (its entry packages/desktop/electron/start.mjs is gone) and
    /// with the Rune app starts only on the Rune engine, whatever the flags say.
    private var sourceIsRuneOnly: Bool {
        let fm = FileManager.default
        return !fm.fileExists(atPath: paths.app.appendingPathComponent("packages/desktop/electron/start.mjs").path)
            && fm.fileExists(atPath: paths.app.appendingPathComponent("packages/desktop-rune/host/main.tsx").path)
    }

    /// Decided once per Mac: Rune wherever this Mac can run it (an engine published for it), and
    /// always for a source without Electron. Elsewhere main's last version runs on Electron, a frozen
    /// tier. --engine and the environment choose by hand.
    private var engineRequested: Bool {
        if sourceIsRuneOnly { return true }
        if let engine = options.engine { return engine == "rune" }
        if options.engineBin != nil { return true }
        return Install.engineAvailable(paths: paths)
    }

    /// Whether this install follows rune, whose versions have no Electron (UpstreamChannel): only
    /// where a version without Electron starts on Rune. Electron chosen by hand or a source whose
    /// launcher.json has no engine for this Mac keeps main, whose last version still runs on
    /// Electron. A source already without Electron keeps rune: main has nothing newer for it.
    /// A rune version that can't start here goes back to the last working version and is kept out
    /// by returned-from until a newer one is published.
    var followsRune: Bool {
        if sourceIsRuneOnly { return true }
        if electronForced { return false }
        if FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) {
            return Install.engineAvailable(paths: paths)
        }
        return true
    }
    /// quiet: hydration's (Stella is already open; the launcher window stays hidden).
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
        if let source = options.source { return .explicit(source, ref: options.sourceRef) }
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
                        "STELLA_RUNE_SERVICES", "STELLA_APP_HYDRATION"]
        let harness = ["STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY", "STELLA_V2_DEV_USER_DATA_DIR",
                       "STELLA_REMOTE_DEBUG_PORT", "STELLA_DEV_HARNESS_SESSION_TOKEN"]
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
        env["STELLA_LAUNCHER_STARTUP_INFO"] = "1"
        // Moves onto a staged launcher itself before every start (updateBeforeRestart): Stella
        // main's Electron versions hand over for launchers without this.
        env["STELLA_LAUNCHER_HANDOVER"] = "1"
        // Answers {"op":"sign-commit"}: Stella signs where it moves before moving (moveHead), and
        // this launcher settles a move cut short before its outside-changes check.
        env["STELLA_LAUNCHER_SIGN_COMMIT"] = "1"
        // Stella follows the branch this launcher follows (app-source-channel.ts).
        // The branch Stella can follow here; Stella itself falls back to main while the remote has none yet.
        if options.source == nil { env[UpstreamChannel.env] = UpstreamChannel.followable }
        env.removeValue(forKey: "STELLA_LAUNCHER_SERVER_ID")
        env.removeValue(forKey: "STELLA_LAUNCHER_SERVER_NAME")
        if options.backend == nil, let server = paths.server {
            env["STELLA_LAUNCHER_SERVER_ID"] = server.serverId
            env["STELLA_LAUNCHER_SERVER_NAME"] = server.name
        }
        if let bin = runtimes?.bunBin ?? bun?.bin { env["STELLA_BUN_PATH"] = bin.path }
        if let runtimes {
            for (key, value) in runtimes.git.runtimeEnv { env[key] = value }
        } else if bundleStage {
            // The pinned git hydration puts in place: what runs git waits for hydration, and
            // then finds it there (rather than /usr/bin/git, which may only offer to install
            // the Command Line Tools).
            for (key, value) in Install.plannedGit(paths: paths, baseEnv: [:]).runtimeEnv { env[key] = value }
        }
        if let signer { env["STELLA_LAUNCHER_PUBKEY"] = signer.publicKeySPKIBase64 }
        if bundleStage {
            // What needs git or the packages waits on this file (app-hydration.ts).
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
        /// Stella exited 0 before it was ready without being asked to quit (with its last output).
        case quitBeforeReady([String])
        case relaunch
        case crashed(sinceReady: TimeInterval, detail: String, output: [String])
        case failed(String, [String])
    }

    private func supervise(electronApp: URL) -> Outcome {
        guard signer != nil else { return .failed("The launcher is not set up.", []) }
        // A first install's app bundle has no checkout yet (bundleStage).
        let spawnedHead = (try? git?.run(["rev-parse", "HEAD"], cwd: paths.app)) ?? ""
        if setup.active(.install) {
            var release: String?
            if options.source == nil, options.backend == nil, paths.server == nil {
                if bundleStage && setupPublishedBundle { release = state.current.bundleCommit }
                else if let git, !spawnedHead.isEmpty,
                        refCommit(git, "refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)") == spawnedHead {
                    release = spawnedHead
                }
            }
            setupStartup = SetupStartup(appRelease: release, engineVersion: engine.map { release == nil ? "other" : $0.version })
        } else {
            // Every start's ending is kept too: a version Stella goes back from carries it (returnToKnownGood).
            setupStartup = SetupStartup(appRelease: nil, engineVersion: engine?.version)
        }
        setupStartup?.head = spawnedHead
        let child = engine == nil ? "Electron" : "stella-engine"
        let process: ElectronProcess
        do {
            if let engine {
                var env = electronEnvironment()
                env["STELLA_LAUNCHER_ENGINE"] = "rune"
                env["STELLA_RUNE_SERVICES"] = "1"
                env.removeValue(forKey: "BUN_RUNTIME_TRANSPILER_CACHE_PATH")
                env["MIMALLOC_PURGE_DELAY"] = "0"
                env["STELLA_RUNE_ROOT"] = paths.app.appendingPathComponent("packages/desktop-rune").path
                if let bin = runtimes?.bunBin ?? bun?.bin { env["STELLA_RUNE_BUN"] = bin.path }
                process = try ElectronProcess(
                    executable: engine.bin, args: [], cwd: paths.app, env: env, logFile: paths.electronLog, isEngine: true)
            } else {
                process = try ElectronProcess(
                    executable: electronApp.appendingPathComponent("Contents/MacOS/Electron"),
                    // Stella doesn't use AppKit window restoration. Skipping it
                    // keeps launch independent of the persistent-UI service, whose
                    // XPC call at launch can block Electron's main thread forever.
                    args: [paths.app.path, "-ApplePersistenceIgnoreState", "YES"],
                    cwd: paths.app,
                    env: electronEnvironment(),
                    logFile: paths.electronLog)
            }
        } catch {
            setupStartup?.termination = "spawn-failed"
            return .failed("Stella could not be started: \(error)", [])
        }
        setupStartup?.spawned()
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
        // Shut down in the launcher's window ends the run however the exit goes: never a crash,
        // a failed start or a rollback.
        var shutdownRequested = false
        var announcedExit: Int32?
        // Stella said its exit before ready is meant (a second launch it handed to the Stella already running).
        var expectedExit = false
        var teardownForced = false
        var focusAsked = 0
        var focusPending = false
        while let event = process.events.next(until: nil) {
            switch event {
            case let .message(message):
                switch message["op"] as? String {
                case "startup":
                    if readyAt == nil, pending == nil, announcedExit == nil {
                        setupStartup?.advance(message["phase"] as? String)
                    }
                case "ready":
                    guard readyAt == nil else { break }
                    guard pending == nil, announcedExit == nil else {
                        // Already given up on (the ready timeout, a reported failure) or on its way
                        // out: this run failed or is ending, however its ready arrives.
                        log("supervisor: \(child) reported ready after this run was ended; ignored")
                        break
                    }
                    readyAt = Date()
                    setupStartup?.ready = true
                    log("supervisor: ready")
                    // Links that arrived while Stella started.
                    if OpenLinks.waiting { process.events.post(.timer("focus")) }
                    if setup.active(.install) {
                        setup.end(.install, "done")
                        setup.flushLater()
                    }
                    if bundleStage { startHydration() }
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
                    if (message["expected"] as? Bool) == true { expectedExit = true }
                    log("supervisor: \(child) is exiting with \(code)")
                    process.after(10, "exit-grace")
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
                case "ready-timeout" where readyAt == nil && pending == nil:
                    log("supervisor: no ready within \(Int(options.readyTimeout))s")
                    setupStartup?.termination = "timeout"
                    pending = ("Stella didn't finish starting within \(Int(options.readyTimeout)) seconds.", process.output.lastLines)
                    process.terminate()
                case "stable" where pending == nil && !spawnedHead.isEmpty:
                    guard let git else { break }
                    do {
                        try git.run(["update-ref", Launcher.knownGoodRef, spawnedHead], cwd: paths.app)
                        log("supervisor: \(Int(options.stableSeconds))s stable; \(Launcher.knownGoodRef) = \(spawnedHead.prefix(12))")
                    } catch {
                        log("supervisor: could not mark known-good: \(error)")
                    }
                case "self-test-quit" where hydrationRunning && !quitDuringSetupTest:
                    // A self-test proves the whole install, hydration included.
                    process.after(0.5, "self-test-quit")
                case "self-test-quit", "shutdown":
                    if name == "shutdown" { shutdownRequested = true }
                    log("supervisor: \(name == "shutdown" ? "Shut down" : "self-test") asks \(child) to quit")
                    quitRequested = true
                    process.send(["op": "quit"])
                    process.after(30, "quit-timeout")
                case "focus" where readyAt != nil && pending == nil:
                    // The same path as opening a second instance: Stella shows and focuses its window,
                    // after handling the link it was opened with.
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
                    // Only the latest ask counts: an earlier one's answer may still be on its way.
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
                if signal == 0 && code == Launcher.relaunchExitCode { return .relaunch }
                if quitRequested && !(signal == 0 && code == 0) {
                    return .failed("Stella didn't quit cleanly when asked (\(detail)).", output)
                }
                if signal == 0 && code == 0 {
                    if readyAt == nil && options.selfTest {
                        return .failed("Stella quit before it finished starting.", output)
                    }
                    // Quitting before it was ready when nobody asked: a version that can't start
                    // looks like this (launch() tries the last working engine and a newer
                    // published version, then shows the failure).
                    if readyAt == nil && !quitRequested && !expectedExit { return .quitBeforeReady(output) }
                    return .quit
                }
                guard let readyAt else {
                    return .failed("Stella stopped before it finished starting (\(detail)).", output)
                }
                return .crashed(sinceReady: Date().timeIntervalSince(readyAt), detail: detail, output: output)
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

    /// {"op":"sign"} signs HEAD (clean) after a move; {"op":"sign-commit"} signs `commit` ahead of
    /// one (STELLA_LAUNCHER_SIGN_COMMIT), so HEAD is signed the moment the move lands.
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
        ui.update(show: .front) {
            $0.phase = .failed
            $0.title = kind == .download ? "Couldn’t download Stella"
                : kind == .setupDownload ? "Couldn’t finish downloading Stella" : title
            $0.offerRecovery = kind == .start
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

    // MARK: - Repair
    //
    // One bounded pass of the user's own model at the checkout (packages/desktop/scripts/
    // launcher-repair.mjs, copied out of the last version that started so a broken checkout
    // can't break its own repair). It commits its fix; the launcher signs it and starts Stella.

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
        // The runner from the last version that started, else the current one.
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

    /// The stella-engine version a commit's launcher.json pins, or nil.
    /// A version from before Stella pinned a stella-engine (Electron only) moves on through its
    /// own Electron-era update code, and on some computers that never applies a version that pins
    /// one: those installs sat on the last Electron version for days while their launcher kept
    /// updating. At start, when HEAD pins no engine and the published version does, move to it the
    /// way a failed start does (pullForwardAfterFailure). If it can't start, the engine fallback
    /// brings this version back, and the version Stella went back from isn't taken again.
    private func takePublishedEngineVersion(git: GitTool, signer: TreeSigner) {
        let app = paths.app
        guard options.engine == nil, options.engineBin == nil,
              FileManager.default.fileExists(atPath: app.appendingPathComponent(".git").path),
              pinnedEngine(git, "HEAD") == nil else { return }
        do {
            guard try signer.changedFiles(git: git, app: app).isEmpty else {
                log("engine-version: this version pins no engine, but the checkout has uncommitted changes; not moving it")
                return
            }
            let head = try git.run(["rev-parse", "HEAD"], cwd: app)
            let tip = try fetchPublished(git)
            if isAncestor(git, tip, of: head) { return }
            guard let tipEngine = pinnedEngine(git, tip) else { return }
            if let fled = refCommit(git, Launcher.returnedFromRef), isAncestor(git, tip, of: fled) {
                log("engine-version: the published \(tip.prefix(12)) is the version Stella went back from; not taking it again")
                return
            }
            guard let to = try ontoPublished(git, head: head, onto: tip) else {
                log("engine-version: \(head.prefix(12)) and the published \(tip.prefix(12)) don't merge cleanly; leaving it")
                return
            }
            status("Updating Stella…")
            try InterruptedMove.advance(git: git, signer: signer, app: app, to: to)
            log("engine-version: this version pins no engine and the published \(tip.prefix(12)) pins \(tipEngine); moved \(head.prefix(12)) to \(to.prefix(12))")
        } catch {
            log("engine-version: couldn't move to the published version: \(error)")
        }
    }

    private func pinnedEngine(_ git: GitTool, _ rev: String) -> String? {
        guard let text = try? git.run(["show", "\(rev):packages/desktop/launcher.json"], cwd: paths.app),
              let json = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let engine = json["stellaEngine"] as? [String: Any]
        else { return nil }
        return engine["version"] as? String
    }

    /// A start that failed (Stella stopped before it was ready, reported a failure, or crashed
    /// twice right after) heals without asking: the recovery window would leave the person with
    /// no Stella until they find the button, and a version that can't start can't update itself.
    /// In order:
    ///  1. back to the last working version (refs/stella/known-good), with this install's own
    ///     changes since then on top when they apply again onto it;
    ///  2. back to the last working version without those own changes when they didn't apply
    ///     again (they stay under returnedFromRef).
    /// Once per broken version: <root>/engine-fallback lists the trees already left
    /// ("<tree> <engine|electron>"), so a version
    /// taken again and failing again goes on to the next step, then to a newer published
    /// version, then to the window. True when something changed and Stella should start again.
    private func recoverStartFailure() -> Bool {
        let ran = engine?.version
        guard FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path),
              let (git, _) = try? tools(),
              let headTree = try? git.run(["rev-parse", "HEAD^{tree}"], cwd: paths.app) else { return false }
        let list = paths.root.appendingPathComponent(SK_FALLBACK_FILE)
        let known = hasKnownGood()
        let knownTree = known ? (try? git.run(["rev-parse", "\(Launcher.knownGoodRef)^{tree}"], cwd: paths.app)) : nil
        var step = sk_recover_first(known ? 1 : 0, headTree, knownTree, try? String(contentsOf: list, encoding: .utf8))
        if step == SK_RECOVER_RETURN_WITH_OWN {
            let knownEngine = pinnedEngine(git, Launcher.knownGoodRef)
            log("recovery: this version (tree \(headTree.prefix(12)), \(ran.map { "stella-engine \($0)" } ?? "on Electron")) could not start; going back to the last working version (tree \((knownTree ?? "").prefix(12)), engine \(knownEngine ?? "Electron"))")
        }
        while step == SK_RECOVER_RETURN_WITH_OWN || step == SK_RECOVER_RETURN_WITHOUT_OWN {
            let automatic = step == SK_RECOVER_RETURN_WITH_OWN
            if !automatic {
                log("recovery: going back to the last working version without this install's own changes since it; they stay under \(Launcher.returnedFromRef)")
            }
            ui.update {
                $0.phase = .starting
                $0.status = "Restoring the last working version…"
                $0.progress = 0
                $0.progressTo = 0.30
            }
            var rc: Int32
            do {
                rc = try returnToKnownGood(automatic: automatic) ? 0 : 1
            } catch {
                log("recovery: going back failed: \(error)")
                rc = -1
            }
            step = sk_recover_next(step, rc)
        }
        guard step == SK_RECOVER_RESTART, let line = sk_fallback_line(headTree, ran) else { return false }
        defer { free(line) }
        let left = (try? String(contentsOf: list, encoding: .utf8)) ?? ""
        try? (left + String(cString: line)).write(to: list, atomically: true, encoding: .utf8)
        return true
    }

    /// Back to the last working version. Automatic (a start that failed) only when this
    /// install's own changes since then come along: false, changing nothing, when they wouldn't.
    /// Chosen in the recovery window, it goes back regardless; they stay under returnedFromRef.
    /// How the start Stella goes back from ended (setupStartup of the last supervised run), beside returnedFromRef:
    /// the app adds it to its would_not_start update count. Best effort; a note for another commit is never read.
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

    @discardableResult
    private func returnToKnownGood(automatic: Bool) throws -> Bool {
        let (git, signer) = try tools()
        guard hasKnownGood() else {
            try reinstall()
            return true
        }
        let app = paths.app
        var replayed: String?
        let knownCommit = try git.run(["rev-parse", "\(Launcher.knownGoodRef)^{commit}"], cwd: app)
        let at = try git.run(["rev-parse", "HEAD"], cwd: app)
        if knownCommit != at, isAncestor(git, knownCommit, of: at) {
            replayed = try? replayOwnChanges(git, known: knownCommit)
            if replayed == nil, automatic {
                log("recovery: this install's own changes since \(knownCommit.prefix(12)) don't go again onto it; not going back by itself")
                return false
            }
        }
        if !(try signer.changedFiles(git: git, app: app)).isEmpty {
            let stamp = ISO8601DateFormatter().string(from: Date())
            try git.run(["stash", "push", "--include-untracked", "-m", "Stella recovery \(stamp)"],
                        cwd: app, extraEnv: GitTool.identityEnv)
            log("recovery: stashed uncommitted changes")
        }
        let head = try git.run(["rev-parse", "HEAD"], cwd: app)
        let knownTree = try git.run(["rev-parse", "\(Launcher.knownGoodRef)^{tree}"], cwd: app)
        let headTree = try git.run(["rev-parse", "HEAD^{tree}"], cwd: app)
        if knownTree != headTree {
            let known = try git.run(["rev-parse", "\(Launcher.knownGoodRef)^{commit}"], cwd: app)
            if isAncestor(git, known, of: head) {
                // Back to that commit itself, not a new one with its tree: later updates then
                // arrive as they would have, with nothing of the version that broke reverted
                // inside them. returnedFromRef keeps what was left, so a failed start doesn't
                // take it again.
                try git.run(["update-ref", Launcher.returnedFromRef, head], cwd: app)
                noteReturnedFrom(git, head: head)
                try git.run(["reset", "--hard", "--quiet", known], cwd: app)
                log("recovery: went back from \(head.prefix(12)) to the last working version \(known.prefix(12))")
                if let replayed, replayed != known {
                    do {
                        try git.run(["merge", "--ff-only", "--quiet", replayed], cwd: app)
                        log("recovery: this install's own changes are back on top: \(replayed.prefix(12))")
                    } catch {
                        log("recovery: putting this install's own changes back failed: \(error)")
                    }
                }
            } else {
                let commit = try git.run(
                    ["commit-tree", knownTree, "-p", head, "-m", SK_RETURN_SUBJECT],
                    cwd: app, extraEnv: GitTool.identityEnv)
                try git.run(["merge", "--ff-only", commit], cwd: app)
                log("recovery: returned to known-good tree \(knownTree.prefix(12)) as \(commit.prefix(12))")
            }
        }
        state.forgetDeps(paths)
        try signer.signHead(git: git, app: app, expected: nil)
        return true
    }

    /// known with HEAD's own changes since it applied again in order, each with its message:
    /// the commits on HEAD's first-parent line after known that the published history doesn't
    /// have (changes applied here, changes merged from the person's other computers). known
    /// itself when there are none; nil when the published history isn't here to tell them
    /// apart, or one of them doesn't apply cleanly onto known (or brings published commits
    /// newer than known).
    private func replayOwnChanges(_ git: GitTool, known: String) throws -> String? {
        let app = paths.app
        guard let published = refCommit(git, "refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)") else {
            return nil
        }
        var cur = known, count = 0
        let list = try git.run(["rev-list", "--first-parent", "--reverse", "--parents", "\(known)..HEAD", "^\(published)"],
                               cwd: app)
        for line in list.split(separator: "\n") {
            let ids = line.split(separator: " ").map(String.init)
            guard ids.count >= 2 else { continue }
            let tree: String?
            if ids.count > 2 {
                if isAncestor(git, ids[2], of: published) { continue }  // an update
                // A merge from elsewhere: merged again, unless it would bring published commits
                // known doesn't have (the version being left).
                guard let base = try? git.run(["merge-base", ids[2], published], cwd: app),
                      isAncestor(git, base, of: known) else { return nil }
                tree = cleanMergeTree(git, base: nil, ours: cur, theirs: ids[2])
            } else {
                tree = cleanMergeTree(git, base: ids[1], ours: cur, theirs: ids[0])
            }
            guard let tree else { return nil }
            let message = try git.run(["log", "-1", "--format=%B", ids[0]], cwd: app)
            cur = try git.run(ids.count > 2 ? ["commit-tree", tree, "-p", cur, "-p", ids[2], "-m", message]
                                            : ["commit-tree", tree, "-p", cur, "-m", message],
                              cwd: app, extraEnv: GitTool.identityEnv)
            count += 1
        }
        if count > 0 { log("recovery: \(count) change(s) of this install's own go again onto \(known.prefix(12))") }
        return cur
    }

    private func isAncestor(_ git: GitTool, _ ancestor: String, of commit: String) -> Bool {
        (try? git.raw(["merge-base", "--is-ancestor", ancestor, commit], cwd: paths.app).code) == 0
    }

    /// The commit a ref names, or nil when there is none.
    private func refCommit(_ git: GitTool, _ ref: String) -> String? {
        guard let result = try? git.raw(["rev-parse", "--verify", "--quiet", "\(ref)^{commit}"], cwd: paths.app),
              result.code == 0 else { return nil }
        let commit = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return commit.isEmpty ? nil : commit
    }

    /// Puts git's names for a merge's copies of a file (`.merge_file_` and six characters, at the checkout's root)
    /// in the checkout's own .git/info/exclude, keeping what is there: copies a merge left never read as changes
    /// made outside Stella, whatever version is checked out (excludeMergeTemps in node-shared/app-source/git.ts).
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

    /// A merge of two commits as a tree when it is clean, else nil. With a base, the changes
    /// from base to theirs go onto ours.
    private func cleanMergeTree(_ git: GitTool, base: String?, ours: String, theirs: String) -> String? {
        // Git's own merge only: a merge driver from the user's global gitattributes (mergiraf, say) or merge.default
        // stays out, as in Stella's merges (BUILTIN_MERGE_CONFIG in node-shared/app-source/git.ts).
        var args = ["-c", "core.attributesFile=/dev/null", "-c", "merge.default=text", "merge-tree", "--write-tree"]
        if let base { args += ["--merge-base", base] }
        args += [ours, theirs]
        guard let result = try? git.raw(args, cwd: paths.app), result.code == 0,
              let tree = result.stdout.split(separator: "\n").first.map({ $0.trimmingCharacters(in: .whitespaces) }),
              !tree.isEmpty else { return nil }
        return tree
    }

    /// The version of Stella published now, fetched into the upstream branch's remote ref.
    private func fetchPublished(_ git: GitTool) throws -> String {
        let app = paths.app
        let upstream = "refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)"
        switch source {
        case let .explicit(location, ref):
            try git.run(["fetch", "--quiet", "--no-tags", location, "+\(ref ?? "HEAD"):\(upstream)"], cwd: app)
        case let .upstream(backend):
            let access = try Install.bootstrapAccess(backend: backend)
            _ = try UpstreamChannel.withFallback { branch in try git.run(
                ["fetch", "--quiet", "--no-tags", access.remote, "+refs/heads/\(branch):\(upstream)"],
                cwd: app,
                extraEnv: [
                    "GIT_CONFIG_COUNT": "2",
                    "GIT_CONFIG_KEY_0": "http.extraHeader",
                    "GIT_CONFIG_VALUE_0": "Authorization: Bearer \(access.token)",
                    "GIT_CONFIG_KEY_1": "protocol.version",
                    "GIT_CONFIG_VALUE_1": "1",
                ]) }
        }
        return try git.run(["rev-parse", "--verify", "\(upstream)^{commit}"], cwd: app)
    }

    /// HEAD moved onto `onto`: a fast-forward when HEAD has nothing of its own, else a clean
    /// merge commit. nil when they don't merge cleanly.
    private func ontoPublished(_ git: GitTool, head: String, onto: String) throws -> String? {
        if isAncestor(git, head, of: onto) { return onto }
        guard let tree = cleanMergeTree(git, base: nil, ours: head, theirs: onto) else { return nil }
        return try git.run(
            ["commit-tree", tree, "-p", head, "-p", onto, "-m", "Merge the published Stella update \(onto.prefix(12))"],
            cwd: paths.app, extraEnv: GitTool.identityEnv)
    }

    /// Stella didn't start. When a newer version of Stella has been published, move to it and
    /// start that before asking anything: a version that can't start can't update itself. Not
    /// the version Stella last went back from, and only once per published version (after the
    /// move it is part of HEAD).
    private func pullForwardAfterFailure() -> Bool {
        guard let git, let signer,
              FileManager.default.fileExists(atPath: paths.app.appendingPathComponent(".git").path) else { return false }
        let app = paths.app
        do {
            guard try signer.changedFiles(git: git, app: app).isEmpty else {
                log("start-failure: the checkout has uncommitted changes; not moving it")
                return false
            }
            let head = try git.run(["rev-parse", "HEAD"], cwd: app)
            let tip = try fetchPublished(git)
            if isAncestor(git, tip, of: head) {
                log("start-failure: nothing newer is published (published \(tip.prefix(12)), here \(head.prefix(12)))")
                return false
            }
            if let fled = refCommit(git, Launcher.returnedFromRef), isAncestor(git, tip, of: fled) {
                log("start-failure: the published \(tip.prefix(12)) is the version Stella went back from; not taking it again")
                return false
            }
            guard let to = try ontoPublished(git, head: head, onto: tip) else {
                log("start-failure: \(head.prefix(12)) and the published \(tip.prefix(12)) don't merge cleanly; leaving it")
                return false
            }
            status("Updating Stella…")
            try InterruptedMove.advance(git: git, signer: signer, app: app, to: to)
            log("start-failure: moved \(head.prefix(12)) to \(to.prefix(12)) (published \(tip.prefix(12))); starting that")
            return true
        } catch {
            log("start-failure: couldn't move to a newer version: \(error)")
            return false
        }
    }

    /// parent with each first-parent commit after ret (up to HEAD) applied again in order, then
    /// the published tip merged: a commit, or nil when any step doesn't apply cleanly. The commits
    /// it makes along the way are only for their trees and merge bases.
    private func replayAfterReturn(_ git: GitTool, ret: String, parent: String, tip: String) throws -> String? {
        let app = paths.app
        var cur = parent
        let list = try git.run(["rev-list", "--first-parent", "--reverse", "--parents", "\(ret)..HEAD"], cwd: app)
        for line in list.split(separator: "\n") {
            let ids = line.split(separator: " ").map(String.init)
            guard ids.count >= 2 else { continue }
            if ids.count == 2 {
                // A change of its own: what it changed goes onto cur.
                guard let tree = cleanMergeTree(git, base: ids[1], ours: cur, theirs: ids[0]) else { return nil }
                cur = try git.run(["commit-tree", tree, "-p", cur, "-m", "replay"], cwd: app, extraEnv: GitTool.identityEnv)
                continue
            }
            // A merge: what it merged is merged again.
            for other in ids.dropFirst(2) {
                guard let tree = cleanMergeTree(git, base: nil, ours: cur, theirs: other) else { return nil }
                cur = try git.run(["commit-tree", tree, "-p", cur, "-p", other, "-m", "replay"], cwd: app,
                                  extraEnv: GitTool.identityEnv)
            }
        }
        if !isAncestor(git, tip, of: cur) {
            guard let tree = cleanMergeTree(git, base: nil, ours: cur, theirs: tip) else { return nil }
            cur = try git.run(["commit-tree", tree, "-p", cur, "-p", tip, "-m", "replay"], cwd: app,
                              extraEnv: GitTool.identityEnv)
        }
        return cur
    }

    /// Undo in launchers before this one added a commit with the last working version's tree
    /// ("Return to the last working version"), and every update merged since kept that
    /// version's files. Once a newer version is published, bring back what that commit took
    /// out and take the published version, so the install runs the published version again.
    /// Once per such commit (healedReturnRef), whatever the outcome.
    private func healReturnedVersion(git: GitTool, signer: TreeSigner) throws {
        let app = paths.app
        let history = try git.run(["log", "--first-parent", "-n", "300", "--format=%H %P%x09%ce%x09%s", "HEAD"], cwd: app)
        var found: (ret: String, parent: String)?
        var returned: UnsafeMutablePointer<CChar>?, returnedFrom: UnsafeMutablePointer<CChar>?
        if sk_find_return(history, &returned, &returnedFrom) != 0, let returned, let returnedFrom {
            found = (String(cString: returned), String(cString: returnedFrom))
        }
        free(returned)
        free(returnedFrom)
        guard let found, refCommit(git, Launcher.healedReturnRef) != found.ret,
              try signer.changedFiles(git: git, app: app).isEmpty else { return }
        let (ret, parent) = found
        let head = try git.run(["rev-parse", "HEAD"], cwd: app)
        let tip = try fetchPublished(git)
        if isAncestor(git, tip, of: parent) {
            log("heal: \(ret.prefix(12)) went back from \(parent.prefix(12)); nothing newer is published yet")
            return
        }
        try git.run(["update-ref", Launcher.healedReturnRef, ret], cwd: app)
        // What came after the return (updates merged, changes made) goes again onto the version
        // it went back from, then the published version: the result is what the install would
        // run had it never gone back. Merges since then kept the old files, so re-applying what
        // the return took out onto HEAD would also undo fixes those merges brought.
        guard let replayed = try replayAfterReturn(git, ret: ret, parent: parent, tip: tip) else {
            log("heal: what came after \(ret.prefix(12)) doesn't apply cleanly onto \(parent.prefix(12)) and the published \(tip.prefix(12)); leaving it")
            return
        }
        let tree = try git.run(["rev-parse", "\(replayed)^{tree}"], cwd: app)
        var commit = ["commit-tree", tree, "-p", head]
        if !isAncestor(git, tip, of: head) { commit += ["-p", tip] }
        commit += ["-m", "Bring back the version the return to the last working version took out"]
        let to = try git.run(commit, cwd: app, extraEnv: GitTool.identityEnv)
        status("Updating Stella…")
        try InterruptedMove.advance(git: git, signer: signer, app: app, to: to)
        log("heal: brought back what \(ret.prefix(12)) took out and took the published \(tip.prefix(12)): \(head.prefix(12)) -> \(to.prefix(12))")
    }

    /// Reinstall: the old app folder goes aside and the next start is a first install, from the
    /// app bundle like any other (prepareForLaunch clones only where there is no bundle for this
    /// Mac). Git isn't needed before Stella is ready again: hydration brings it. Not under a
    /// hydration still setting this folder up: it finishes first, or stops when it only waits
    /// for the connection.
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
