import { useEffect } from "react";
import { deviceTimeZone, PHONE_ZONE_STALE_MS } from "@stella/contracts/schedule-zone";
import { backendClient } from "@/platform/backend/backend-client";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";

const RECHECK_MS = 15 * 60_000;
const REPORT_AGAIN_MS = 6 * 60 * 60_000;
const FIRST_REPORT_WAIT_MS = 5_000;

export const useReportTimeZone = (): void => {
  const { hasConnectedAccount } = useAuthSessionState();

  useEffect(() => {
    if (!hasConnectedAccount) return;
    let reported: string | null = null;
    let reportAgainAt = 0;
    const report = () => {
      const timeZone = deviceTimeZone();
      const now = Date.now();
      if (!timeZone || (timeZone === reported && now < reportAgainAt)) return;
      reported = timeZone;
      reportAgainAt = now + REPORT_AGAIN_MS;
      void backendClient
        .call("schedules.reportZone", { timeZone, source: "computer" })
        .then((owner) => {
          // A phone's fresher report won: this computer's zone decides once that report goes stale.
          if (reported !== timeZone || owner.zone === timeZone || owner.phoneReportedAt === undefined) return;
          const phoneStaleAt = owner.phoneReportedAt + PHONE_ZONE_STALE_MS + RECHECK_MS;
          reportAgainAt = Math.min(reportAgainAt, Math.max(now + RECHECK_MS, phoneStaleAt));
        })
        .catch(() => {
          reported = null;
        });
    };
    // The first time zone lookup loads the zone data (tens of ms on a slow machine), so the
    // first report waits until the app is idle instead of holding up its first screen.
    const first =
      typeof window.requestIdleCallback === "function"
        ? window.requestIdleCallback(report, { timeout: FIRST_REPORT_WAIT_MS })
        : null;
    const firstTimer = first === null ? window.setTimeout(report, 0) : null;
    const timer = window.setInterval(report, RECHECK_MS);
    window.addEventListener("focus", report);
    return () => {
      if (first !== null) window.cancelIdleCallback(first);
      if (firstTimer !== null) window.clearTimeout(firstTimer);
      window.clearInterval(timer);
      window.removeEventListener("focus", report);
    };
  }, [hasConnectedAccount]);
};

export function ScheduleZoneReporter() {
  useReportTimeZone();
  return null;
}
