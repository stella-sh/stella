import { currentPlanReadings, samePlanReading, type PlanReading } from "@stella/contracts/plan-usage";
import type { EngineAccountAccess } from "./engine-account-access.js";

const REPORT_EVERY_MS = 60_000;

/** Shares this computer's plan readings with the account, so a phone or another computer can show them. */
export class PlanReadingsSync {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reportedAt = Number.NEGATIVE_INFINITY;
  private reporting = false;
  private disposed = false;
  private sent = "";
  private readonly unsubscribe: () => void;

  constructor(
    private readonly options: {
      engineAccounts: EngineAccountAccess;
      loadDeviceId: () => Promise<string | null>;
      read: () => PlanReading[];
    },
  ) {
    this.unsubscribe = options.engineAccounts.onSettingsChanged(() => this.schedule());
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
  }

  private unreported(): PlanReading[] {
    const settings = this.options.engineAccounts.settings();
    if (!settings) this.sent = "";
    const synced = settings?.planReadings;
    if (!synced) return [];
    return this.options.read().filter((reading) => {
      const known = synced.find(({ provider, account }) => provider === reading.provider && account === reading.account);
      return !known || (reading.sampledAt > known.sampledAt && !samePlanReading(known, reading));
    });
  }

  schedule(): void {
    if (this.disposed || this.timer || this.reporting) return;
    if (this.unreported().length === 0) return;
    const wait = Math.max(0, this.reportedAt + REPORT_EVERY_MS - performance.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.report();
    }, wait);
    this.timer.unref?.();
  }

  private async report(): Promise<void> {
    const readings = currentPlanReadings(this.unreported(), Date.now());
    const key = JSON.stringify(readings);
    if (readings.length === 0 || key === this.sent) return;
    this.reporting = true;
    this.reportedAt = performance.now();
    try {
      const deviceId = await this.options.loadDeviceId();
      if (!deviceId) return;
      await this.options.engineAccounts.reportPlanReadings({ deviceId, readings });
      this.sent = key;
    } catch (error) {
      console.warn(`[plan-readings] sharing failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.reporting = false;
      this.schedule();
    }
  }
}
