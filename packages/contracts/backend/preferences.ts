import type { BackgroundUpkeepAnswer, BackgroundUpkeepChoice } from "../upkeep.js";
import type { AlwaysOnChoice } from "../always-on.js";
import type { AlwaysOnStatus } from "../always-on-status.js";
export const PREFERENCE_LOCALES = [
  "en",
  "es",
  "fr",
  "de",
  "it",
  "pt",
  "nl",
  "ru",
  "ja",
  "zh-Hans",
  "zh-Hant",
  "ko",
  "pl",
  "sv",
  "nb",
  "da",
  "fi",
  "cs",
  "el",
  "tr",
  "ro",
  "hu",
  "ar",
  "hi",
  "id",
  "vi",
  "th",
  "he",
] as const;
export type PreferenceLocale = (typeof PREFERENCE_LOCALES)[number];

export const PREFERRED_BROWSERS = [
  "arc",
  "brave",
  "chrome",
  "edge",
  "firefox",
  "opera",
  "safari",
  "vivaldi",
  "none",
] as const;
export type PreferredBrowser = (typeof PREFERRED_BROWSERS)[number];

export const FEEDBACK_MAX_CHARS = 32_000;
export const FEEDBACK_CONTACT_MAX_CHARS = 200;

export type Preferences = {
  locale: PreferenceLocale | null;
  preferredBrowser: PreferredBrowser | null;
  telemetryEnabled: boolean;
  telemetrySet?: boolean;
  emotesEnabled: boolean;
  emotesAvailable: boolean;
  supportAccessUntil: number | null;
  supportAccessLog: SupportAccessEntry[];
  backgroundUpkeep?: BackgroundUpkeepChoice | null;
  alwaysOn?: AlwaysOnChoice | null;
  /** Whether this account's days may be counted: "on" once a computer that allows counts said so, "off" wins. */
  usageCounts?: UsageCountsChoice | null;
};

export type UsageCountsChoice = "on" | "off";

export type SupportAccessEntry = {
  at: number;
  action: "granted" | "revoked" | "accessed";
  tool?: string;
};

export type PreferenceCalls = {
  "preferences.set": {
    args: {
      locale?: PreferenceLocale;
      preferredBrowser?: PreferredBrowser;
      telemetryEnabled?: boolean;
      emotesEnabled?: boolean;
      backgroundUpkeep?: BackgroundUpkeepAnswer;
      backgroundUpkeepIfUndecided?: boolean;
      alwaysOn?: AlwaysOnChoice;
      usageCounts?: UsageCountsChoice;
      usageCountsIfUnset?: boolean;
    };
    result: Preferences;
  };
  "support.grant": { args: Record<string, never>; result: Preferences };
  "support.revoke": { args: Record<string, never>; result: Preferences };
  "feedback.submit": {
    args: {
      message: string;
      contact?: string;
      appVersion?: string;
      platform?: string;
      /** Leaves out the sender's name, email, contact and account; nothing on the note can be answered. */
      anonymous?: boolean;
    };
    result: null;
  };
};

export type PreferenceViews = {
  "preferences.get": { args: Record<string, never>; result: Preferences };
  "alwaysOn.status": { args: Record<string, never>; result: AlwaysOnStatus };
};
