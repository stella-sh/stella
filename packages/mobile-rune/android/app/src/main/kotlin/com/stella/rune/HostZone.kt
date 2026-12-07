package com.stella.rune

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.system.Os
import java.io.File
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.YearMonth

/**
 * The phone's time zone as `TZ`. PsychoScript (the Views VM inside the engine) finds the local
 * zone only through `TZ` or `/etc/localtime`, and an Android app has neither: with no `TZ` a view's
 * `getHours()` came out in UTC (and, before views/src/zone.ts, its locale date formatting stopped
 * the view's thread).
 *
 * Set before the engine library loads (Engine.kt): the zone's IANA name when its file is readable
 * where PsychoScript looks (`/usr/share/zoneinfo/<name>`, never on Android so far), else the same
 * zone as a POSIX rule from java.time (this year's offsets and changes, as views/src/zone.ts builds
 * it). Java's own zone and V8's (ICU) don't read `TZ` as a rule, so they are unchanged. When the
 * phone's zone changes (or the date turns), `TZ` follows for this process's C library; a view VM
 * keeps the zone it read until the next launch.
 */
object HostZone {
  /** A `TZ` the launch environment set wins. */
  private val inherited = !System.getenv("TZ").isNullOrEmpty()
  @Volatile private var watching = false

  @JvmStatic fun apply() {
    if (inherited) return
    try {
      val value = tzValue(ZoneId.systemDefault())
      if (Os.getenv("TZ") != value) {
        Os.setenv("TZ", value, true)
        AppLog.write("info", "time zone: TZ=$value")
      }
    } catch (e: Exception) {
      AppLog.write("warn", "time zone: ${e.message}")
    }
  }

  /** Follows the phone's zone after launch: a new zone, a time set by hand, midnight. */
  fun watch(ctx: Context) {
    if (watching) return
    watching = true
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_TIMEZONE_CHANGED)
      addAction(Intent.ACTION_TIME_CHANGED)
      addAction(Intent.ACTION_DATE_CHANGED)
    }
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(c: Context, i: Intent) {
        java.util.TimeZone.setDefault(null)
        apply()
      }
    }
    // System broadcasts: not exported, so no other app can send them here (the system still does).
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ctx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      ctx.registerReceiver(receiver, filter)
    }
  }

  /** `TZ` for `zone`: its name when PsychoScript can read the zone's file, else a POSIX rule. */
  fun tzValue(zone: ZoneId, now: Instant = Instant.now()): String {
    val id = zone.id
    if (id.isNotEmpty() && !id.contains("..") && !id.startsWith("/")) {
      val readable = try {
        File("/usr/share/zoneinfo/$id").inputStream().use { s ->
          val head = ByteArray(4)
          s.read(head) == 4 && String(head, Charsets.US_ASCII) == "TZif"
        }
      } catch (_: Exception) {
        false
      }
      if (readable) return id
    }
    return posix(zone, now)
  }

  /** `<-07>` / `<+0530>`: a zone abbreviation POSIX takes for any offset (minutes east of UTC). */
  private fun abbreviation(east: Int): String {
    val sign = if (east < 0) "-" else "+"
    val a = Math.abs(east)
    val m = a % 60
    return "<$sign${"%02d".format(a / 60)}${if (m != 0) "%02d".format(m) else ""}>"
  }

  /** A POSIX offset: hours west of UTC (`7`, `-5:30`), from minutes west. */
  private fun westOffset(west: Int): String {
    val sign = if (west < 0) "-" else ""
    val a = Math.abs(west)
    val m = a % 60
    return "$sign${a / 60}${if (m != 0) ":" + "%02d".format(m) else ""}"
  }

  /** `Mm.w.d/time`: the wall-clock moment of a change, as POSIX names it (week 5 = the month's last). */
  private fun rule(at: Instant, westBefore: Int): String {
    val local = LocalDateTime.ofInstant(at.minusSeconds(westBefore * 60L), ZoneOffset.UTC)
    val days = YearMonth.of(local.year, local.month).lengthOfMonth()
    val date = local.dayOfMonth
    val week = if (date + 7 > days) 5 else (date + 6) / 7
    val h = local.hour
    val m = local.minute
    val s = local.second
    var time = "$h"
    if (m != 0 || s != 0) time += ":" + "%02d".format(m)
    if (s != 0) time += ":" + "%02d".format(s)
    // java.time: Monday = 1 … Sunday = 7; POSIX: Sunday = 0.
    val weekday = local.dayOfWeek.value % 7
    return "M${local.monthValue}.$week.$weekday${if (time == "2") "" else "/$time"}"
  }

  /** This year's zone as a POSIX rule: a fixed offset, or standard and daylight time with the two changes. */
  fun posix(zone: ZoneId, now: Instant): String {
    val rules = zone.rules
    val year = LocalDateTime.ofInstant(now, ZoneOffset.UTC).year
    val start = LocalDateTime.of(year, 1, 1, 0, 0).toInstant(ZoneOffset.UTC)
    val end = LocalDateTime.of(year + 1, 1, 1, 0, 0).toInstant(ZoneOffset.UTC)
    /** Minutes west of UTC at an instant, as JavaScript's getTimezoneOffset counts. */
    fun west(i: Instant) = -rules.getOffset(i).totalSeconds / 60
    data class Change(val at: Instant, val before: Int, val after: Int)
    val changes = ArrayList<Change>()
    var cursor = start
    while (changes.size < 3) {
      val t = rules.nextTransition(cursor) ?: break
      val at = t.instant
      if (!at.isBefore(end)) break
      val before = -t.offsetBefore.totalSeconds / 60
      val after = -t.offsetAfter.totalSeconds / 60
      if (before != after) changes.add(Change(at, before, after))
      cursor = at
    }
    val current = west(now)
    val fixed = "${abbreviation(-current)}${westOffset(current)}"
    if (changes.size != 2) return fixed
    // Standard time is the one further west; daylight time moves the clock ahead of it.
    val std = maxOf(changes[0].before, changes[0].after)
    val dst = minOf(changes[0].before, changes[0].after)
    val begin = changes.firstOrNull { it.after == dst }
    val finish = changes.firstOrNull { it.after == std }
    if (std == dst || begin == null || finish == null) return fixed
    return "${abbreviation(-std)}${westOffset(std)}${abbreviation(-dst)}${westOffset(dst)},${rule(begin.at, std)},${rule(finish.at, dst)}"
  }
}