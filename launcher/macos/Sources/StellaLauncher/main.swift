import AppKit
import Darwin
import Foundation

if CommandLine.arguments.dropFirst().contains("--version") {
    print(LauncherUpdater.ownVersion)
    exit(0)
}

let usage = """
usage: StellaLauncher [--start [--show]] [--recovery] [--version] [--self-test] [--source <path|git url>]
                      [--source-ref <ref>] [--backend <url>] [--bun <path>] [--hold <seconds>]
                      [--recovery-choice return|repair|retry|quit] [--capture-dir <dir>]
                      [--engine electron|rune] [--engine-bin <path>]

Opening the launcher starts Stella right away; its window shows only for an
install or update step, or when Stella can't start. --recovery (or holding
Option while opening Stella) shows the window with its Start, rollback and
reinstall controls instead. --start is a launcher taking over after an update
(--show keeps the window up while it does); --version prints the launcher's
build number.

Environment: STELLA_LAUNCHER_ROOT (install root, for testing),
STELLA_LAUNCHER_KEY_FILE (0600 PEM instead of the keychain),
STELLA_LAUNCHER_BACKEND_URL (wins over <root>/server.json, the self-hosted
server Stella picked), STELLA_LAUNCHER_STABLE_SECONDS,
STELLA_LAUNCHER_READY_TIMEOUT_SECONDS, STELLA_LAUNCHER_UPDATE_URL (check this
launcher/stable/ instead, even for a local build or a test root),
STELLA_LAUNCHER_UPDATE_DELAY_SECONDS, STELLA_LAUNCHER_UPDATE_REQUIREMENT (with
STELLA_LAUNCHER_UPDATE_URL only: the code requirement an update must meet),
STELLA_LAUNCHER_ENGINE=rune|electron (the engine; by default Rune wherever this
Mac can run it), STELLA_LAUNCHER_ENGINE_BIN (a local
stella-engine binary; implies rune), STELLA_LAUNCHER_BUNDLE_MANIFEST (a URL or path
of the app bundle a first install opens from, instead of the one the backend's
bootstrap offers).
"""

func parseOptions() -> Options {
    var options = Options()
    var args = Array(CommandLine.arguments.dropFirst())
    func value(_ flag: String) -> String {
        guard !args.isEmpty else {
            FileHandle.standardError.write(Data("\(flag) needs a value\n\(usage)\n".utf8))
            exit(64)
        }
        return args.removeFirst()
    }
    while !args.isEmpty {
        let arg = args.removeFirst()
        switch arg {
        case "--self-test": options.selfTest = true
        case "--start": options.startNow = true
        case "--show": options.showWindow = true
        case "--recovery": options.recovery = true
        case "--hold-window": options.holdWindow = URL(fileURLWithPath: value(arg))
        case "--source": options.source = value(arg)
        case "--source-ref": options.sourceRef = value(arg)
        case "--backend": options.backend = value(arg)
        case "--bun": options.localBun = value(arg)
        case "--engine": options.engine = value(arg)
        case "--engine-bin": options.engineBin = value(arg)
        case "--hold": options.hold = TimeInterval(value(arg)) ?? 0
        case "--capture-dir": options.captureDir = URL(fileURLWithPath: value(arg))
        case "--recovery-choice":
            guard let choice = RecoveryChoice(rawValue: value(arg)) else {
                FileHandle.standardError.write(Data("unknown recovery choice\n".utf8))
                exit(64)
            }
            options.recoveryChoice = choice
        case "-h", "--help":
            print(usage)
            exit(0)
        default:
            // Finder adds -psn_… on older systems; ignore anything unknown.
            if !arg.hasPrefix("-psn") { log("launcher: ignoring argument \(arg)") }
        }
    }
    return options
}

let paths = LauncherPaths.resolve()
try? FileManager.default.createDirectory(at: paths.logs, withIntermediateDirectories: true)
for file in [paths.launcherLog, paths.electronLog, paths.installLog] { trimLog(file) }
Logger.shared = Logger(url: paths.launcherLog)
var options = parseOptions()
if !options.selfTest, !options.startNow, NSEvent.modifierFlags.contains(.option) { options.recovery = true }

// A launcher handing over in a quiet restart's chain (a trial, a newer launcher).
if let quiet = QuietRestart.kind(ProcessInfo.processInfo.environment[QuietRestart.environment]) {
    QuietRestart.set(quiet, why: "handed a restart Stella asked to keep in the background")
}
unsetenv(QuietRestart.environment)

LauncherTrial.adopt(lockFile: paths.lockFile)
if !LauncherTrial.pending, let installed = InstalledCopy.of(Bundle.main.bundleURL) {
    InstalledCopy.forward(to: installed)
}
if !InstanceLock.acquire(paths.lockFile, wait: options.startNow ? 10 : 0) {
    log("launcher: another launcher owns \(paths.root.path); exiting")
    exit(options.selfTest ? 1 : 0)
}
if options.recovery, !LauncherTrial.pending { TrialRecord.clearRefused(paths.root) }

DownloadSource.handOver(root: paths.root)

let launcher = Launcher(options: options, paths: paths)
LauncherTrial.onReopen = { launcher.reopened() }
LauncherTrial.onLink = { launcher.linkWaiting() }
if !LauncherTrial.pending, !options.selfTest, InstalledCopy.registrable(Bundle.main.bundleURL) {
    DispatchQueue.global().async { LauncherUpdater.registerLinks(Bundle.main.bundleURL) }
}

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler {
        log("launcher: signal \(sig); stopping Stella")
        launcher.current?.terminate()
        exit(128 + sig)
    }
    source.resume()
    signalSources.append(source)
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        launcher.ui.installMenu()
        Thread.detachNewThread {
            let code = launcher.run()
            launcher.ui.waitForCaptures()
            log("launcher: exit \(code)")
            exit(code)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        log("launcher: reopened")
        launcher.reopened()
        return false
    }

    /// stella:// links (Info.plist CFBundleURLTypes): the ones a cold launch was opened with come
    /// before applicationDidFinishLaunching, later ones while the launcher runs.
    func application(_ application: NSApplication, open urls: [URL]) {
        launcher.opened(links: urls.map(\.absoluteString))
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
