import { readBackendAccountEpoch, readBackendAccountSubject, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { htmlViewMedia } from "@/views/html-view-drive";
import { viewDriveMediaPath } from "@stella/views/links";
import { injectDocumentMedia } from "@stella/views/html-view";

export type DocumentMedia = ReturnType<typeof createDocumentMedia>;

/** Only the assets the trusted document loader resolved get slots. The HTML may
 * request those placeholders, never a path of its own choosing. Native grants
 * must wait for the document to commit: WebKit clears them on every navigation. */
export function createDocumentMedia() {
  const epoch = readBackendAccountEpoch();
  const slots = new Map<string, string>();
  const revoke = new Set<() => void>();
  let closed = false;
  const allowed = () => !closed && epoch === readBackendAccountEpoch() && !!readBackendAccountSubject();
  const dispose = () => {
    closed = true;
    slots.clear();
    for (const reset of revoke) reset();
    revoke.clear();
  };
  return {
    async url(path: string) {
      const src = "stella://drive/" + path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
      if (!allowed() || !viewDriveMediaPath(src)) return null;
      const placeholder = "stella://drive/" + crypto.randomUUID() + src.slice(src.lastIndexOf("."));
      slots.set(placeholder, src);
      return placeholder;
    },
    dispose,
    mount(id: string, html: string) {
      if (!slots.size || !allowed()) return null;
      const document = crypto.randomUUID();
      const platform = (globalThis as { __native?: { env?: { platform?: string } } }).__native?.env?.platform;
      if (platform !== "ios" && platform !== "android") return null;
      const media = htmlViewMedia(id, platform, {
        allowed,
        wait: async () => allowed(),
        onRevoke(reset) {
          revoke.add(reset);
          const stop = subscribeBackendAccount(dispose);
          return () => { stop(); revoke.delete(reset); };
        },
      });
      return {
        html: injectDocumentMedia(html, document),
        follow: media.follow,
        reset: media.reset,
        setVisible: media.setVisible,
        async reply(data: Record<string, unknown>, post: (message: unknown) => void) {
          if (data.document !== document || typeof data.src !== "string" || !Number.isSafeInteger(data.id)) return;
          const src = slots.get(data.src);
          if (!src || !allowed()) return;
          const url = await media.resolve(src).catch(() => null);
          if (allowed()) post({ type: "stella:view-drive-src", id: data.id, url });
        },
      };
    },
  };
}
