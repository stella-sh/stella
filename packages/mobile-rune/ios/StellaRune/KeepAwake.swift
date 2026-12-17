import UIKit

/// The screen kept on (`UIApplication.isIdleTimerDisabled`) while anything asks for it, each by
/// its own reason: realtime voice (`VoicePeer`), dictation (`Mic`), and the TS side's
/// `keepAwake {reason, on}` (ui/native/keep-awake.ts: watching a task run). The screen sleeps
/// again as soon as the last reason lets go, and never stays held while the app is off screen.
/// Rune's `Tx::set_keep_awake` drives the same flag, but only for its own iOS view; the phone's
/// layer is embedded, so the app holds it here.
enum KeepAwake {
  private static var reasons = Set<String>()
  private static var inBackground = false
  private static var watching = false

  static func handle(_ m: [String: Any]) -> Bool {
    guard (m["cmd"] as? String) == "keepAwake", let reason = m["reason"] as? String, !reason.isEmpty else { return false }
    let on = (m["on"] as? Bool) ?? false
    set(reason, on)
    return true
  }

  static func set(_ reason: String, _ on: Bool) {
    guard Thread.isMainThread else { return DispatchQueue.main.async { set(reason, on) } }
    watch()
    let changed = on ? reasons.insert(reason).inserted : reasons.remove(reason) != nil
    if changed { apply("\(on ? "+" : "-")\(reason)") }
  }

  private static func watch() {
    guard !watching else { return }
    watching = true
    inBackground = UIApplication.shared.applicationState == .background
    let nc = NotificationCenter.default
    _ = nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
      inBackground = true
      apply("background")
    }
    _ = nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
      inBackground = false
      apply("foreground")
    }
  }

  private static func apply(_ why: String) {
    let on = !reasons.isEmpty && !inBackground
    if UIApplication.shared.isIdleTimerDisabled != on { UIApplication.shared.isIdleTimerDisabled = on }
    AppLog.shared.write("info", "[keepAwake] \(why): idleTimerDisabled=\(UIApplication.shared.isIdleTimerDisabled) holds=[\(reasons.sorted().joined(separator: ","))]")
  }
}