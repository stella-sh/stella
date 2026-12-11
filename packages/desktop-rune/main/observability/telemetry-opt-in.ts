import { loadLocalPreferences, updateLocalPreferences } from "@stella/node-shared/preferences/local-preferences";
import { telemetryOptInRequiredHere } from "@stella/node-shared/preferences/telemetry-opt-in-region";

/**
 * On a computer in an opt-in place, optional telemetry waits for a yes ("pending": both switches read off) until
 * the user answers the question Stella asks once telemetry could go (signed in, or using Stella's model). Written
 * down for the launchers; Stella itself holds telemetry there even when it can't be (local-preferences.ts). Not
 * asked when both switches are already off, and asked once: an answer stays.
 */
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