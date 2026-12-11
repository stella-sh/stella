export function getPlatform(): string {
  return window.desktop?.platform ?? "unknown";
}
