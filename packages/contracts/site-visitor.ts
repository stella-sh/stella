const BOT = /bot|crawl|spider|slurp|curl|wget|python|go-http|headless|axios|okhttp|powershell|winhttp|libwww|java\/|node-fetch|undici|preview/i;
const TABLET = /iPad|Tablet/i;
const ANDROID = /Android/i;
const MOBILE = /Mobile/i;
const PHONE = /iPhone|iPod|Android|Mobile/i;
const IOS = /iPhone|iPad|iPod/i;
const CHROMEOS = /CrOS/i;
const WINDOWS = /Windows/i;
const MAC = /Mac OS X|Macintosh/i;
const LINUX = /Linux|X11/i;

export type SiteVisitorDevice = "bot" | "tablet" | "phone" | "desktop";

/** A desktop user agent that names no system is a link checker (Dec 3-10: every installer fetched within a minute). */
export const siteVisitorDevice = (ua: string, verifiedBot = false): SiteVisitorDevice => {
  if (!ua || BOT.test(ua) || verifiedBot) return "bot";
  if (TABLET.test(ua) || (ANDROID.test(ua) && !MOBILE.test(ua))) return "tablet";
  if (PHONE.test(ua)) return "phone";
  if (!WINDOWS.test(ua) && !MAC.test(ua) && !LINUX.test(ua) && !CHROMEOS.test(ua)) return "bot";
  return "desktop";
};

export const siteVisitorOs = (ua: string): string => {
  if (ANDROID.test(ua)) return "android";
  if (IOS.test(ua)) return "ios";
  if (CHROMEOS.test(ua)) return "chromeos";
  if (WINDOWS.test(ua)) return "windows";
  if (MAC.test(ua)) return "mac";
  if (LINUX.test(ua)) return "linux";
  return "other";
};