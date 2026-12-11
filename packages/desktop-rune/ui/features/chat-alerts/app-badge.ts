import { fixed } from "@/theme";

/** What the app badge (Dock count, Windows taskbar overlay) shows: the sum of every part's unread count. */
const parts = new Map<string, number>();
let published = -1;

let cachedOverlayCount = -1;
let cachedOverlayUrl: string | undefined;

const overlayIconFor = (count: number): string | undefined => {
  if (window.desktop?.platform !== "win32" || count <= 0) return undefined;
  const clamped = count > 99 ? 100 : count;
  if (clamped === cachedOverlayCount) return cachedOverlayUrl;
  const size = 32;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return undefined;
  context.fillStyle = fixed.badge;
  context.beginPath();
  context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  context.fill();
  const label = count > 99 ? "99+" : String(count);
  context.fillStyle = fixed.white;
  context.font = `600 ${label.length > 2 ? 13 : label.length > 1 ? 17 : 20}px "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(label, size / 2, size / 2 + 1);
  cachedOverlayCount = clamped;
  cachedOverlayUrl = canvas.toDataURL("image/png");
  return cachedOverlayUrl;
};

/** Sets one source's share of the app badge ("stella" for her chat, "messages" for people) and shows the total. */
export const setAppBadgePart = (source: string, count: number): void => {
  const next = Math.max(0, Math.floor(count) || 0);
  if (next > 0) parts.set(source, next);
  else parts.delete(source);
  let total = 0;
  for (const value of parts.values()) total += value;
  if (total === published) return;
  published = total;
  window.desktop?.system?.setUnreadBadge?.({
    count: total,
    ...(total > 0 ? { overlayIconDataUrl: overlayIconFor(total) } : {}),
  });
};