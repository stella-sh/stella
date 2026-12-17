import { useContext, useEffect, useState } from "react";
import { markdownAssetRefs } from "@stella/contracts/html-relative-assets";
import { documentAssets } from "@/features/cloud/document-assets";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";

export type MarkdownAssets = {
  images: Record<string, string>;
  links: Map<string, string>;
  text: string;
};

// A source absent from Rune's image map is normally a file on this computer.
// Use non-numeric blob keys so a missing or pending remote image cannot fall
// through to a local path. Only the trusted image loader sees the signed URL.
export function useMarkdownAssets(text: string): MarkdownAssets | undefined {
  const path = useContext(DisplayFileSourceContext)?.publishedDocument;
  const [result, setResult] = useState<{ path: string; original: string; assets: MarkdownAssets }>();
  useEffect(() => {
    if (!path || !text) return;
    const controller = new AbortController();
    const epoch = readBackendAccountEpoch();
    const current = () => !controller.signal.aborted && epoch === readBackendAccountEpoch();
    const load = async () => {
      const assets = await documentAssets(path, text, controller.signal).catch(() => null);
      if (!current()) return;
      const links = new Map<string, string>();
      const pictures = new Set<string>();
      const edits = new Map<number, { end: number; key: string }>();
      markdownAssetRefs(text, (start, end, ref) => {
        if (/^(?:https?:|data:|#|mailto:|tel:|stella:)/iu.test(ref)) return;
        const key = `blob:document-${start}`;
        edits.set(start, { end, key });
        const linked = assets?.link(ref);
        if (!linked) return;
        links.set(key, linked);
        if (/\.(?:png|jpe?g|webp|gif|avif|svg|bmp|ico|heic|heif)$/iu.test(linked)) pictures.add(linked);
      });
      const images: Record<string, string> = {};
      let prepared = "";
      let cursor = 0;
      for (const [start, { end, key }] of [...edits].sort((a, b) => a[0] - b[0])) {
        if (start < cursor) continue;
        prepared += text.slice(cursor, start) + key;
        cursor = end;
      }
      prepared += text.slice(cursor);
      if (pictures.size && current()) {
        const batch = await backendClient.call("drive.fileUrls", { paths: [...pictures] }).catch(() => null);
        for (const [key, target] of links) {
          const file = batch?.files[target];
          if (file?.path === target && /^https:\/\//iu.test(file.url)) images[key] = file.url;
        }
      }
      if (current()) setResult({ path, original: text, assets: { images, links, text: prepared } });
    };
    void load();
    return () => controller.abort();
  }, [path, text]);
  return path && result?.path === path && result.original === text ? result.assets : undefined;
}
