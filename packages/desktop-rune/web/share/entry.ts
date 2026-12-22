// The page a shared Stella View opens on (stella.sh/c/<slug>; web/share/build.ts): the view's
// version written into the page by the share Worker runs here in PsychoScript's WebAssembly, as the
// web chat runs views (web/views), for a visitor with no Stella account. Its storage is local to
// the visitor's browser, or the App's one shared copy on a link people use together, and it can't ask Stella or send to a chat; everything else a view can do
// is the browser's (fetch subject to CORS, clipboard, links, downloads, notifications).
//
// fetch here has no relay for sites that send no CORS headers (the web chat's `views.fetch`): a
// visitor has no account, so a relay would be an open proxy anyone could drive from Stella's
// network (a link is free to make), and charging it to the sharer's account would let strangers use
// up the sharer's own limits. Signed-in web views, desktop and phone reach every public site.
import "../globals";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { togetherName } from "@stella/contracts/backend/together";
import { isPrivateSharedViewPage, parseSharedViewPayload, VIEW_SHARE_PAYLOAD_ELEMENT_ID, type SharedViewPayload } from "@stella/contracts/view-share";
import type { ViewStorageState, ViewStorageWrite } from "@stella/views/storage-sync";
import { TogetherRoom } from "@stella/views/together";
import { installSheet } from "../dom/sheet";
import { loadMarkdownParser } from "../dom/markdown";
import { pressedByKeys } from "../dom/host";
import { modalOpen } from "../dom/overlay";
import { onEngineEvent, webEngine } from "../engine";
import { createWebViewsHost, type WebViewsBackend } from "../views/views-host";
import { preloadViews } from "../views/wasm-vm";
import { LocalI18nProvider } from "@/shared/i18n/I18nProvider";
import { SharedViewPage } from "../../ui/views/SharedViewPage";

const ONLY_IN_STELLA = (what: string) => async () => {
  throw new Error(`${what} works only inside Stella, not on a shared view.`);
};

preloadViews();
installSheet();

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
const together = payload?.together !== undefined;
let room: TogetherRoom | null = null;
const NAME_KEY = "stella-together-name";
const TOGETHER_CONVERSATION = "link";
const readName = (): string | null => {
  try {
    return localStorage.getItem(NAME_KEY);
  } catch {
    return null;
  }
};

const views = createWebViewsHost({
  keepSpare: false,
  // Nothing of an App used together is kept in a guest's browser: it goes when the owner stops sharing.
  ...(together ? { disk: { read: async () => { const saved = room?.saved(); return saved ? { v: 1 as const, pending: {}, ...saved } : null; }, write: async () => undefined } } : {}),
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
  engine: webEngine,
  on: onEngineEvent,
  windowPortal: () => null,
  pressedByKeys,
  modalOpen,
  views,
};

if (!payload) {
  document.getElementById("boot")?.remove();
  root.textContent = "This shared view couldn't be read.";
} else {
  if (payload.source.includes("Markdown")) void loadMarkdownParser();
  const slug = /^\/c\/([^/]+)/u.exec(location.pathname)?.[1] ?? "view";
  const filePath = `shared/${slug}.view.tsx`;
  const offer = (version: SharedViewPayload) =>
    views.offerMessages(
      [
        {
          toolEvents: [
            {
              type: "tool_result",
              timestamp: version.createdAt,
              payload: { toolName: "view", details: { filePath, slug, title: version.title, kind: version.kind, source: version.source, createdAt: version.createdAt, ...(version.data !== undefined ? { data: version.data } : {}) } },
            },
          ],
        },
      ],
      version.together ? TOGETHER_CONVERSATION : null,
    );
  if (payload.together) {
    // The App's owner saved a new version or new data: take it from the page's own address, keeping what's on screen.
    const reload = async () => {
      const page = await fetch(location.pathname, { cache: "no-store" });
      const next = page.ok ? new DOMParser().parseFromString(await page.text(), "text/html").getElementById(VIEW_SHARE_PAYLOAD_ELEMENT_ID) : null;
      const version = next ? parseSharedViewPayload(JSON.parse(next.textContent ?? "")) : null;
      if (version?.together) offer(version);
    };
    const { socket } = payload.together;
    const joined = new TogetherRoom(() => socket, togetherName(readName()), () => void reload().catch(() => undefined));
    room = joined;
    window.addEventListener("online", joined.retryNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") joined.retryNow();
    });
    views.connectBackend(
      {
        call: (_name: "viewStorage.write", args: ViewStorageWrite) => joined.remote.write(args),
        watch: (view: string, args: { viewId: string }, onValue: (state: ViewStorageState) => void) => (view === "viewStorage.get" ? joined.remote.watch(args.viewId, onValue) : () => undefined),
      } as WebViewsBackend,
      `link:${slug}`,
    );
  }
  offer(payload);
  const rename = (name: string) => {
    try {
      localStorage.setItem(NAME_KEY, name);
    } catch {
      // A browser that keeps nothing asks again next time.
    }
    room?.rename(name);
  };
  createRoot(root).render(createElement(LocalI18nProvider, null, createElement(SharedViewPage, { filePath, title: payload.title, isPrivate: isPrivateSharedViewPage(raw), room, onRename: rename })));
}