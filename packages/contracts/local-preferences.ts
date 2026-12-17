export type RealtimeVoiceProvider = "stella" | "openai" | "xai";

export type RealtimeVoiceUnderlyingProvider = "muse" | "openai" | "xai";

export type ReadAloudVoiceProvider = "stella" | "openai";

export type RealtimeVoiceSelections = {
  muse?: string;
  /** Chosen for GPT-Live, which still answers where Muse isn't set up (self-hosted servers). */
  gptlive?: string;
  openai?: string;
  xai?: string;
  stella?: string;
};

export type RealtimeVoicePreferences = {
  provider: RealtimeVoiceProvider;
  model?: string;
  voices?: RealtimeVoiceSelections;
  enabled?: boolean;
  readAloudProvider?: ReadAloudVoiceProvider;
};

export const resolveRealtimeUnderlyingProvider = (
  prefs: Pick<RealtimeVoicePreferences, "provider">,
): RealtimeVoiceUnderlyingProvider => {
  if (prefs.provider === "xai") return "xai";
  if (prefs.provider === "openai") return "openai";
  return "muse";
};

export const isRealtimeVoiceEnabled = (
  prefs: Pick<RealtimeVoicePreferences, "enabled"> | null | undefined,
): boolean => prefs?.enabled === true;

export const getRealtimeVoiceSessionRouteKey = (
  prefs: Pick<RealtimeVoicePreferences, "provider">,
): string => `${prefs.provider}:${resolveRealtimeUnderlyingProvider(prefs)}`;

export const hasRealtimeVoiceSessionRouteChanged = (
  previous: Pick<RealtimeVoicePreferences, "provider">,
  next: Pick<RealtimeVoicePreferences, "provider">,
): boolean =>
  getRealtimeVoiceSessionRouteKey(previous) !==
  getRealtimeVoiceSessionRouteKey(next);

export const resolveReadAloudProvider = (
  prefs: Pick<RealtimeVoicePreferences, "readAloudProvider">,
): ReadAloudVoiceProvider =>
  prefs.readAloudProvider === "openai" ? "openai" : "stella";

const REALTIME_VOICE_PROVIDERS: readonly RealtimeVoiceProvider[] = [
  "stella",
  "openai",
  "xai",
];

export const coerceRealtimeVoiceProvider = (
  value: string,
): RealtimeVoiceProvider =>
  (REALTIME_VOICE_PROVIDERS as readonly string[]).includes(value)
    ? (value as RealtimeVoiceProvider)
    : "stella";
