// The page a shared Stella View opens on (stella.sh/c/<slug>; web/share/build.ts): the view's
// version written into the page by the share Worker runs here in PsychoScript's WebAssembly, as the
// web chat runs views (web/views), for a visitor with no Stella account. Its storage is local to
// the visitor's browser, and it can't ask Stella or send to a chat; everything else a view can do
// is the browser's (fetch subject to CORS, clipboard, links, downloads, notifications).
//
// fetch here has no relay for sites that send no CORS headers (the web chat's `views.fetch`): a
// visitor has no account, so a relay would be an open proxy anyone could drive from Stella's
// network (a link is free to make), and charging it to the sharer's account would let strangers use
// up the sharer's own limits. Signed-in web views, desktop and phone reach every public site.
import "../globals";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { isPrivateSharedViewPage, parseSharedViewPayload, VIEW_SHARE_PAYLOAD_ELEMENT_ID } from "@stella/contracts/view-share";
import { installSheet } from "../dom/sheet";
import { loadMarkdownParser } from "../dom/markdown";
import { pressedByKeys } from "../dom/host";
import { modalOpen } from "../dom/overlay";
import { onEngineEvent, webEngine } from "../engine";
import { createWebViewsHost } from "../views/views-host";
import { preloadViews } from "../views/wasm-vm";
import { LocalI18nProvider } from "@/shared/i18n/I18nProvider";
import { SharedViewPage } from "../../ui/views/SharedViewPage";

const ONLY_IN_STELLA = (what: string) => async () => {
  throw new Error(`${what} works only inside Stella, not on a shared view.`);
};

preloadViews();
installSheet();

const views = createWebViewsHost({
  keepSpare: false,
  capabilities: (browser) => ({
    ...browser,
    ask: ONLY_IN_STELLA("stella.ask"),
    send: ONLY_IN_STELLA("stella.send"),
    keepFile: ONLY_IN_STELLA("stella.keepFile"),
    removeFile: ONLY_IN_STELLA("stella.removeFile"),
  }),
});
(globalThis as Record<string, unknown>).stella = {
  now: () => performance.timeOrigin + performance.now(),
  command: () => {},
  // The page's own engine: views' media players read, play and seek their elements through it, and
  // full screen is the browser's.
  engine: webEngine,
  on: onEngineEvent,
  windowPortal: () => null,
  pressedByKeys,
  modalOpen,
  views,
};

const root = document.getElementById("root")!;
const element = document.getElementById(VIEW_SHARE_PAYLOAD_ELEMENT_ID);
let payload: ReturnType<typeof parseSharedViewPayload> = null;
let raw: unknown = null;
try {
  raw = element ? JSON.parse(element.textContent ?? "") : null;
  payload = parseSharedViewPayload(raw);
} catch {
  payload = null;
}
if (!payload) {
  document.getElementById("boot")?.remove();
  root.textContent = "This shared view couldn't be read.";
} else {
  if (payload.source.includes("Markdown")) void loadMarkdownParser();
  const slug = /^\/c\/([^/]+)/u.exec(location.pathname)?.[1] ?? "view";
  // Its own file per link, so each shared view keeps its own storage in this browser.
  const filePath = `shared/${slug}.view.tsx`;
  views.offerMessages([
    {
      toolEvents: [
        {
          type: "tool_result",
          timestamp: payload.createdAt,
          payload: { toolName: "view", details: { filePath, slug, title: payload.title, source: payload.source, createdAt: payload.createdAt, ...(payload.data !== undefined ? { data: payload.data } : {}) } },
        },
      ],
    },
  ]);
  createRoot(root).render(createElement(LocalI18nProvider, null, createElement(SharedViewPage, { filePath, title: payload.title, isPrivate: isPrivateSharedViewPage(raw) })));
}
