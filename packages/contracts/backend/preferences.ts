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

/** Why someone reported one of Stella's replies (Google Play's AI-generated content policy). */
export const RESPONSE_REPORT_REASONS = ["offensive", "sexual", "dangerous", "misleading", "other"] as const;
export type ResponseReportReason = (typeof RESPONSE_REPORT_REASONS)[number];
/** The reply as the person saw it; the rest of a longer one is cut off. */
export const RESPONSE_REPORT_TEXT_MAX_CHARS = 32_000;
export const RESPONSE_REPORT_NOTE_MAX_CHARS = 2_000;
export const RESPONSE_REPORT_ID_MAX_CHARS = 200;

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
};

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
  /**
   * One of Stella's replies, reported for review. It names the reply in its chat and carries the
   * text as shown, since a computer's chat never reaches the server.
   */
  "feedback.reportResponse": {
    args: {
      conversationId: string;
      messageId: string;
      response: string;
      reason?: ResponseReportReason;
      note?: string;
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
