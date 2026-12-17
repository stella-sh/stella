import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { HTML_VIEW_PICTURE_SCHEME, injectHtmlViewBridge } from "@stella/views/html-view";
import { viewDriveMediaPath } from "@stella/views/links";
import { readBackendAccountOwner, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { platformCapabilities } from "@/platform/capabilities";
import { htmlViewDrive } from "@/views/html-view-drive";
import type { WebviewRequest } from "../../../../host/rune-jsx/props";

/** This instance belongs to one account and one frame. Only the static
 * embedder can mint tokens; the page can request no additional files. */
export function createDocumentMedia() {
  const owner = readBackendAccountOwner();
  const current = () => !!owner && readBackendAccountOwner() === owner;
  const drive = htmlViewDrive(() => ({
    indexedOwner: current,
    allowed: async () => current(),
    allowedNow: () => false,
    open: () => {},
  }));
  const hosted = new Map<string, string>();
  const hostMedia = platformCapabilities.webChat ? {
    document: drive.document,
    live: true,
    resolve: async (src: unknown) => typeof src === "string" && hosted.has(src) ? drive.browserSource(hosted.get(src)) : null,
    permitted: drive.permitted,
    subscribe: subscribeBackendAccount,
  } : undefined;
  return {
    async url(path: string) {
      const src = driveLinkTarget(path.split("/").map(encodeURIComponent).join("/"));
      if (viewDriveMediaPath(src) !== path || !drive.permitted()) return null;
      if (!hostMedia) return drive.pictureUrl(src, false);
      const alias = driveLinkTarget(`${drive.document}/${hosted.size}.${path.split(".").pop()}`);
      hosted.set(alias, src);
      return alias;
    },
    page(html: string) {
      return hosted.size ? injectHtmlViewBridge(html, {
        data: null, storage: {}, theme: { dark: false, accent: "", platform: "web" },
        mediaDocument: drive.document, hostMedia: true,
      }) : html;
    },
    props: {
      hostMedia,
      protocols: [HTML_VIEW_PICTURE_SCHEME],
      onRequest(r: WebviewRequest) {
        void drive.serve(r.url, r.headers).catch(() => ({ status: 404, headers: {}, body: "" }))
          .then(response => stella.engine.webview.respond(r.rid, response)).catch(() => undefined);
      },
    },
    dispose: drive.dispose,
  };
}

export type DocumentMedia = ReturnType<typeof createDocumentMedia>;
