import Foundation
import UIKit

/// The phone's time zone as `TZ`. PsychoScript (the Views VM inside the engine) finds the local
/// zone only through `TZ` or `/etc/localtime`, and an iOS app's sandbox hides `/etc/localtime`: with
/// no `TZ` a view's `getHours()` came out in UTC (and, before views/src/zone.ts, its locale date
/// formatting stopped the view's thread). A simulator reads its Mac's file, so it never showed there.
///
/// Set at launch before the engine starts: the zone's IANA name when its file is readable where
/// PsychoScript looks (`/usr/share/zoneinfo/<name>`), else the same zone as a POSIX rule from
/// Foundation's clock (this year's offsets and changes, as views/src/zone.ts builds it). Foundation,
/// JavaScriptCore and ICU keep finding the zone themselves: they take `TZ` only when it is a zone
/// name, and a POSIX rule always carries digits. When the phone's zone changes (or the date turns),
/// `TZ` follows for this process's C library; a view VM keeps the zone it read until the next launch.
enum HostZone {
  /// A `TZ` the launch environment set (a development run's override) wins.
  private static let inherited = !(ProcessInfo.processInfo.environment["TZ"] ?? "").isEmpty
  private static var watching = false

  static func apply() {
    if inherited { return }
    // Foundation takes `TZ` as its own zone when it is a zone name: drop ours to see the phone's.
    let named = getenv("TZ").map { TimeZone(identifier: String(cString: $0)) != nil } ?? false
    if named {
      unsetenv("TZ")
      NSTimeZone.resetSystemTimeZone()
    }
    let value = tzValue(TimeZone.current)
    if named || getenv("TZ").map({ String(cString: $0) }) != value {
      setenv("TZ", value, 1)
      tzset()
      NSTimeZone.resetSystemTimeZone()
      AppLog.shared.write("info", "time zone: TZ=\(value)")
    }
    if !watching {
      watching = true
      // A new zone (travel, the user's setting), a carrier time update, midnight.
      NotificationCenter.default.addObserver(forName: UIApplication.significantTimeChangeNotification, object: nil, queue: .main) { _ in
        HostZone.apply()
      }
    }
  }

  /// `TZ` for `zone`: its name when PsychoScript can read the zone's file, else a POSIX rule.
  static func tzValue(_ zone: TimeZone, now: Date = Date()) -> String {
    let id = zone.identifier
    #if STELLA_DEV
    // A simulator can read its Mac's zone files: STELLA_ZONE_POSIX=1 takes the phone's path.
    if App.launchSettings["STELLA_ZONE_POSIX"] == "1" { return posix(zone, now: now) }
    #endif
    if !id.isEmpty, !id.contains(".."), !id.hasPrefix("/"),
       let data = FileManager.default.contents(atPath: "/usr/share/zoneinfo/\(id)"),
       data.starts(with: Array("TZif".utf8)) {
      return id
    }
    return posix(zone, now: now)
  }

  /// `<-07>` / `<+0530>`: a zone abbreviation POSIX takes for any offset (minutes east of UTC).
  private static func abbreviation(east: Int) -> String {
    let sign = east < 0 ? "-" : "+"
    let a = abs(east)
    let m = a % 60
    return "<\(sign)\(String(format: "%02d", a / 60))\(m != 0 ? String(format: "%02d", m) : "")>"
  }

  /// A POSIX offset: hours west of UTC (`7`, `-5:30`), from minutes west.
  private static func westOffset(_ west: Int) -> String {
    let sign = west < 0 ? "-" : ""
    let a = abs(west)
    let m = a % 60
    return "\(sign)\(a / 60)\(m != 0 ? ":" + String(format: "%02d", m) : "")"
  }

  /// `Mm.w.d/time`: the wall-clock moment of a change, as POSIX names it (week 5 = the month's last).
  private static func rule(at instant: Date, westBefore: Int) -> String {
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(identifier: "UTC")!
    let local = instant.addingTimeInterval(-Double(westBefore) * 60)
    let c = utc.dateComponents([.year, .month, .day, .weekday, .hour, .minute, .second], from: local)
    let days = utc.range(of: .day, in: .month, for: local)!.count
    let date = c.day!
    let week = date + 7 > days ? 5 : (date + 6) / 7
    let h = c.hour!, m = c.minute!, s = c.second!
    var time = "\(h)"
    if m != 0 || s != 0 { time += ":" + String(format: "%02d", m) }
    if s != 0 { time += ":" + String(format: "%02d", s) }
    return "M\(c.month!).\(week).\(c.weekday! - 1)\(time == "2" ? "" : "/\(time)")"
  }

  /// This year's zone as a POSIX rule: a fixed offset, or standard and daylight time with the two changes.
  static func posix(_ zone: TimeZone, now: Date) -> String {
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(identifier: "UTC")!
    let year = utc.component(.year, from: now)
    let start = utc.date(from: DateComponents(year: year, month: 1, day: 1))!
    let end = utc.date(from: DateComponents(year: year + 1, month: 1, day: 1))!
    /// Minutes west of UTC at an instant, as JavaScript's getTimezoneOffset counts.
    func west(_ d: Date) -> Int { -zone.secondsFromGMT(for: d) / 60 }
    var changes: [(at: Date, before: Int, after: Int)] = []
    var cursor = start
    while changes.count < 3, let next = zone.nextDaylightSavingTimeTransition(after: cursor), next < end {
      let before = west(next.addingTimeInterval(-1))
      let after = west(next)
      if before != after { changes.append((next, before, after)) }
      cursor = next
    }
    let current = west(now)
    let fixed = "\(abbreviation(east: -current))\(westOffset(current))"
    guard changes.count == 2 else { return fixed }
    // Standard time is the one further west; daylight time moves the clock ahead of it.
    let std = max(changes[0].before, changes[0].after)
    let dst = min(changes[0].before, changes[0].after)
    guard std != dst,
          let begin = changes.first(where: { $0.after == dst }),
          let finish = changes.first(where: { $0.after == std }) else { return fixed }
    return "\(abbreviation(east: -std))\(westOffset(std))\(abbreviation(east: -dst))\(westOffset(dst)),\(rule(at: begin.at, westBefore: std)),\(rule(at: finish.at, westBefore: dst))"
  }
}