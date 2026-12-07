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
  /**
   * Whether anyone ever set `telemetryEnabled` on this account; unset reads as on but isn't a choice to
   * copy onto a computer. Older servers leave it out: then an "off" still counts, but an "on" may be only
   * the default and never turns a computer's telemetry back on.
   */
  telemetrySet?: boolean;
  /** Stella uses 7TV and BetterTTV emotes in place of emoji. Off unless turned on. */
  emotesEnabled: boolean;
  /** Whether this account may turn Emotes on at all (allowlisted accounts only; the toggle hides when false). */
  emotesAvailable: boolean;
  supportAccessUntil: number | null;
  supportAccessLog: SupportAccessEntry[];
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
    };
    result: null;
  };
};

export type PreferenceViews = {
  "preferences.get": { args: Record<string, never>; result: Preferences };
};
