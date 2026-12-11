export type Platform = "unknown" | "mac" | "windows" | "linux" | "ios" | "android";
export type PhonePlatform = Extract<Platform, "ios" | "android">;

export function detectPhonePlatform(userAgent: string, maxTouchPoints: number): PhonePlatform | null {
  const ua = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return "ios";
  if (ua.includes("android")) return "android";
  // iPadOS Safari uses a Mac user agent; maxTouchPoints distinguishes it from a Mac.
  if (ua.includes("mac") && maxTouchPoints > 0) return "ios";
  return null;
}

export function detectPlatform(): Platform {
  if (typeof navigator === "undefined") return "unknown";
  const phone = detectPhonePlatform(navigator.userAgent, navigator.maxTouchPoints);
  if (phone) return phone;
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("mac")) return "mac";
  if (ua.includes("windows")) return "windows";
  if (ua.includes("linux") || ua.includes("cros") || ua.includes("x11")) return "linux";
  return "unknown";
}

export function isPhonePlatform(platform: Platform | null): platform is PhonePlatform {
  return platform === "ios" || platform === "android";
}
