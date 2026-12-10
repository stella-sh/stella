export const CHAT_FRAME_ID = "stella-chat-frame";
export const CHAT_APP_PATH = "/chat-app/index.html";

export function adoptChatFrameSource(
  frameId: string,
  appPath: string,
  preloadStyles: string[] = [],
  preloadScripts: string[] = [],
): void {
  const frame = document.getElementById(frameId);
  if (!frame || frame.getAttribute("src")) return;
  let source = appPath;
  try {
    const own = window.localStorage.getItem("stella:web-renderer");
    if (own && /^\/chat-app\/u\/u-[0-9a-f]{24}\/(?:[0-9a-f]{40}|[0-9a-f]{64})\/$/.test(own)) {
      source = `${own}index.html`;
    }
  } catch {
  }
  const rawFragment = window.location.hash.replace(/^#\??/, "");
  const fragment = new URLSearchParams(rawFragment);
  const containsHandoff =
    rawFragment.length > 0 &&
    (fragment.has("ott") || /^(?:[a-z2-7]{12}|[a-z2-7]{16})$/.test(fragment.get("invite") ?? ""));
  frame.setAttribute(
    "src",
    `${source}${containsHandoff ? window.location.hash : ""}`,
  );
  if (source === appPath && document.head) {
    const version = preloadScripts[0] || preloadStyles[0] || "";
    let shouldPreload = true;
    if (version) {
      try {
        shouldPreload =
          window.localStorage.getItem("stella:chat-preload-v") !== version;
      } catch {
      }
    }
    if (shouldPreload) {
      for (let i = 0; i < preloadStyles.length; i += 1) {
        const link = document.createElement("link");
        link.rel = "preload";
        link.as = "style";
        link.href = preloadStyles[i]!;
        document.head.appendChild(link);
      }
      for (let i = 0; i < preloadScripts.length; i += 1) {
        const link = document.createElement("link");
        link.rel = "preload";
        link.as = "script";
        link.crossOrigin = "anonymous";
        (link as HTMLLinkElement & { fetchPriority?: string }).fetchPriority = "low";
        link.href = preloadScripts[i]!;
        document.head.appendChild(link);
      }
      if (version) {
        frame.addEventListener(
          "load",
          () => {
            try {
              window.localStorage.setItem("stella:chat-preload-v", version);
            } catch {
            }
          },
          { once: true },
        );
      }
    }
  }
  if (containsHandoff) {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  }
}

export const buildChatFrameBootScript = (
  preloadStyles: string[] = [],
  preloadScripts: string[] = [],
): string =>
  `(${adoptChatFrameSource.toString()})(${JSON.stringify(CHAT_FRAME_ID)},${JSON.stringify(CHAT_APP_PATH)},${JSON.stringify(preloadStyles)},${JSON.stringify(preloadScripts)});`;

export const CHAT_FRAME_BOOT_SCRIPT = buildChatFrameBootScript();
