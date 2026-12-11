export type StellaHostKind = "desktop" | "website" | "browser-dev";

const websiteBuild = import.meta.env.VITE_STELLA_WEB_BUILD === "1";
// The phone app (Mobile Rune) builds this UI as a web build too; it is not the web chat.
const mobileRuneBuild = import.meta.env.VITE_STELLA_MOBILE_RUNE === "1";

export const stellaHostKind = (): StellaHostKind => {
  if (websiteBuild) return "website";
  if (typeof window !== "undefined" && window.desktop) return "desktop";
  return "browser-dev";
};

export const isWebsiteHost = (): boolean => stellaHostKind() === "website";

/** The phone app (Mobile Rune), which runs this UI as a web build. */
export const isMobileRuneHost = (): boolean => mobileRuneBuild;

const browserCanSelectSpeaker = (): boolean =>
  typeof HTMLMediaElement !== "undefined" &&
  "setSinkId" in HTMLMediaElement.prototype;

export const platformCapabilities = Object.freeze({
  website: websiteBuild,
  /** stella.sh/chat in a browser tab: no computer of the person's own behind the chat. */
  webChat: websiteBuild && !mobileRuneBuild,
  onboarding: !websiteBuild,
  nativeBridges: !websiteBuild,
  phoneAccess: !websiteBuild,
  shortcuts: !websiteBuild,
  nativeSettings: !websiteBuild,
  localFiles: !websiteBuild,
  localModels: !websiteBuild,
  realtimeVoice: !websiteBuild,
  /** The website build has no media page, so it can't open the microphone. */
  dictation: !websiteBuild,
  browserUploads: websiteBuild,
  automaticExecutionLabel: websiteBuild ? "Automatic" : "This computer",
  canSelectSpeaker: browserCanSelectSpeaker,
});
