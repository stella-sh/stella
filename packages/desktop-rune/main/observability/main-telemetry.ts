import { unlink } from "node:fs/promises";
import path from "node:path";
import { app } from "../../host/platform/index.ts";
import type { TelemetryEnvironment } from "@stella/contracts/telemetry";
import { RemoteTelemetryClient } from "@stella/node-shared/observability/remote-telemetry";
import { telemetryHttpEndpoint } from "@stella/node-shared/observability/telemetry-endpoints";
import { getTelemetryEnabled } from "@stella/node-shared/preferences/local-preferences";

type MainTelemetryOptions = {
  stellaDataDirPath: string;
  environment: Extract<TelemetryEnvironment, "development" | "production">;
  getAuthToken: () => Promise<string | null>;
  /** Signed in to a Stella account here (stored, no network): nothing is recorded or kept while signed out. */
  hasAccount: () => boolean;
};

export const initMainProcessTelemetry = (options: MainTelemetryOptions) => {
  const environment = options.environment;
  const telemetryDir = path.join(options.stellaDataDirPath, "telemetry");
  // Before v2, events recorded while signed out waited here for a sign-in; none of them go now.
  void unlink(path.join(telemetryDir, "desktop-main-v1.jsonl")).catch(() => undefined);
  const client = new RemoteTelemetryClient({
    spoolPath: path.join(telemetryDir, "desktop-main-v2.jsonl"),
    getContext: () => ({
      environment,
      source: "desktop-main",
      release: app.getVersion(),
    }),
    getTransportConfig: async () => {
      const authToken = (await options.getAuthToken())?.trim();
      const endpoint = authToken ? telemetryHttpEndpoint(environment, authToken) : null;
      return authToken && endpoint ? { endpoint, authToken } : null;
    },
    // Only while signed in: what is recorded while signed out is dropped, and signing out drops what waits
    // (the next flush finds it off), so nothing from a signed-out stretch is sent after a later sign-in.
    isEnabled: () => {
      try {
        return options.hasAccount() && getTelemetryEnabled(options.stellaDataDirPath);
      } catch {
        return false;
      }
    },
  });

  void client.record({
    type: "app.lifecycle",
    component: "desktop-main",
    phase: "starting",
  });
  app.on("ready", () => {
    const startupMs = Math.max(0, Math.round(process.uptime() * 1_000));
    void client.record({
      type: "app.lifecycle",
      component: "desktop-main",
      phase: "ready",
      durationMs: startupMs,
    });
    void client.record({
      type: "app.performance",
      component: "desktop-main",
      metric: "startup",
      durationMs: startupMs,
      outcome: "success",
    });
  });
  app.on("child-process-gone", (_event, details) => {
    void client.record({
      type: "app.error",
      component: "desktop-main",
      severity: "error",
      errorClass: "ElectronChildProcessGone",
      errorCode: details.reason,
      recovered: false,
    });
  });
  app.on("render-process-gone", (_event, _webContents, details) => {
    void client.record({
      type: "app.error",
      component: "desktop-renderer",
      severity: "error",
      errorClass: "ElectronRenderProcessGone",
      errorCode: details.reason,
      recovered: false,
    });
  });

  return client;
};
