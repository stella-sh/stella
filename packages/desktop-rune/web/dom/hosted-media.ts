import type { WebviewProps } from "../../host/rune-jsx/props";

// Unlike a native WebView, a sandboxed iframe can't use our custom schemes or even
// load a blob URL created by its parent. Let it position trusted sibling elements
// inside its own bounds. Never accept arbitrary CSS, URLs, HTML or event handlers.
export function hostedMedia(frame: HTMLIFrameElement, host: NonNullable<WebviewProps["hostMedia"]>) {
  type Player = HTMLImageElement | HTMLVideoElement | HTMLAudioElement;
  const layer = document.createElement("div");
  layer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;border-radius:inherit;isolation:isolate";
  const slots = new Map<number, { player: Player; source: string }>();
  function remove(id: number) {
    const player = slots.get(id)?.player;
    if (!player) return;
    slots.delete(id);
    player.remove();
    player.removeAttribute("src");
    if (player instanceof HTMLMediaElement) player.load();
  }
  function update(event: MessageEvent) {
    const data = event.data;
    if (event.source !== frame.contentWindow || data?.type !== "stella:view-media-layout" || data.document !== host.document || !Array.isArray(data.items)) return;
    const keep = new Set<number>();
    for (const item of data.items.slice(0, 256)) {
      if (!item || !Number.isSafeInteger(item.id) || ![item.x, item.y, item.w, item.h, item.radius].every(Number.isFinite)) continue;
      const { tag, id, src, poster } = item;
      if (tag !== "img" && tag !== "video" && tag !== "audio") continue;
      if ((src != null && typeof src !== "string") || (poster != null && typeof poster !== "string")) continue;
      keep.add(id);
      const source = JSON.stringify([tag, src, poster]);
      if (slots.get(id)?.source !== source) {
        remove(id);
        const player: Player = document.createElement(tag as "video" | "audio" | "img");
        slots.set(id, { player, source });
        player.style.position = "absolute";
        player.style.maxWidth = "none";
        const current = () => slots.get(id)?.player === player;
        const reply = (error: boolean) => {
          if (!current()) return;
          const width = player instanceof HTMLImageElement ? player.naturalWidth : player instanceof HTMLVideoElement ? player.videoWidth : 0;
          const height = player instanceof HTMLImageElement ? player.naturalHeight : player instanceof HTMLVideoElement ? player.videoHeight : 0;
          frame.contentWindow?.postMessage({ type: "stella:view-media-size", id, src, width, height, error }, "*");
          if (error) player.style.display = "none";
        };
        player.addEventListener("error", () => reply(true));
        player.addEventListener(tag === "img" ? "load" : "loadedmetadata", () => reply(false));
        if (player instanceof HTMLMediaElement) {
          player.controls = host.live;
          player.preload = "metadata";
          player.muted = item.muted === true;
          player.setAttribute("controlslist", "nodownload");
          player.style.pointerEvents = host.live ? "auto" : "none";
        }
        if (player instanceof HTMLVideoElement && poster) void host.resolve(poster).then(url => {
          if (url && current() && host.permitted()) player.poster = url;
        });
        if (src) void host.resolve(src).then(url => {
          if (!current()) return;
          if (!url || !host.permitted()) return reply(true);
          player.src = url;
        }, () => reply(true));
        layer.append(player);
      }
      const { style } = slots.get(id)!.player;
      // A sibling layer cannot paint behind text inside an opaque iframe. Keep
      // captions readable and backgrounds below the other hosted media.
      style.zIndex = item.background === true ? "-1" : "auto";
      style.opacity = item.background === true && item.behindText === true ? "0.3" : "1";
      style.left = `${item.x}px`;
      style.top = `${item.y}px`;
      style.width = `${Math.max(0, item.w)}px`;
      style.height = `${Math.max(0, item.h)}px`;
      style.borderRadius = `${item.radius}px`;
      if (["contain", "cover", "fill", "none", "scale-down"].includes(item.fit)) style.objectFit = item.fit;
    }
    for (const id of slots.keys()) if (!keep.has(id)) remove(id);
  }
  frame.after(layer);
  window.addEventListener("message", update);
  const stop = host.subscribe(() => { for (const id of slots.keys()) remove(id); });
  return () => {
    stop();
    window.removeEventListener("message", update);
    for (const id of slots.keys()) remove(id);
    layer.remove();
  };
}