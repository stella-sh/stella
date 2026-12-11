import { loadLocalPreferences, updateLocalPreferences } from "@stella/node-shared/preferences/local-preferences";
import { telemetryOptInRequiredHere } from "@stella/node-shared/preferences/telemetry-opt-in-region";

export const noteTelemetryOptIn = (stellaDataDir: string): void => {
  try {
    const prefs = loadLocalPreferences(stellaDataDir);
    if (prefs.telemetryOptIn !== null) return;
    if (!telemetryOptInRequiredHere()) return;
    updateLocalPreferences(stellaDataDir, (current) => (current.telemetryOptIn === null ? { telemetryOptIn: "pending" } : null));
  } catch {
    // Unreadable preferences: the switches read off until they can be read anyway.
  }
};