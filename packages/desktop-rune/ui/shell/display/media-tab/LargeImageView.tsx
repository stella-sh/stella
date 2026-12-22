import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DisplayFileBlob } from "@/shared/hooks/use-display-file-data";
import type { WebviewRequest } from "../../../../host/rune-jsx/props";
import { naturalImageSize } from "../../../../host/platform/encoded-image-size";
import { radius, useTokens } from "../../../theme";

/** The engine draws no picture longer than this on a side (rune-image MAX_SIDE): it leaves the place empty. */
const ENGINE_MAX_SIDE = 8192;
const HEADER_BYTES = 256 * 1024;
const SCHEME = "stella-picture";
const PROTOCOLS = [SCHEME];
const PAGE_URL = `${SCHEME}://localhost/index.html`;

export type LargeImage = { url: string; width: number; height: number };

/** The picture's size when it is too long for the engine to draw; null for every other one. */
export function useLargeImage(file: DisplayFileBlob | null | undefined): LargeImage | null {
  const [large, setLarge] = useState<LargeImage | null>(null);
  useEffect(() => {
    if (!file || file.mimeType.includes("svg")) return;
    let cancelled = false;
    void file.blob.slice(0, HEADER_BYTES).arrayBuffer().then(
      (header) => {
        const size = naturalImageSize(new Uint8Array(header));
        if (!cancelled && size && Math.max(size.width, size.height) > ENGINE_MAX_SIDE) setLarge({ url: file.url, ...size });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [file]);
  return large && large.url === file?.url ? large : null;
}

/**
 * Long pictures (a full-page screenshot, a panorama) fill the pane's short way and scroll the other, so they can be
 * read; one that is only big is shown whole. A click switches to its actual size and back.
 */
const pageHtml = ({ width, height }: LargeImage, background: string, dark: boolean): string => {
  const fit = height > width * 2 ? "tall" : width > height * 2 ? "wide" : "whole";
  return `<!doctype html><html data-fit="${fit}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>
:root{color-scheme:${dark ? "dark" : "light"}}
html,body{margin:0;height:100%;background:${background}}
body{display:flex;overflow:auto;-webkit-user-select:none;user-select:none}
img{display:block;margin:auto;flex:none;cursor:zoom-in;-webkit-user-drag:none}
[data-fit=tall] img{width:min(100%,${width}px);height:auto}
[data-fit=wide] img{height:min(100%,${height}px);width:auto}
[data-fit=whole] img{max-width:100%;max-height:100%}
[data-actual] img{width:${width}px;height:${height}px;max-width:none;max-height:none;cursor:zoom-out}
</style></head><body><img alt="" src="picture"><script>
const root=document.documentElement,img=document.querySelector("img");
img.onclick=(e)=>{const b=img.getBoundingClientRect(),x=(e.clientX-b.left)/b.width,y=(e.clientY-b.top)/b.height;
root.toggleAttribute("data-actual");const n=img.getBoundingClientRect();
document.body.scrollBy(n.left+x*n.width-e.clientX,n.top+y*n.height-e.clientY)};
</script></body></html>`;
};

type LargeImageProps = { file: DisplayFileBlob; image: LargeImage; label: string };

/** A new page per file and theme, each with its own id: the engine opens none for a new element with an old one's id and place. */
export function LargeImageView(props: LargeImageProps) {
  const { dark } = useTokens();
  return <LargeImagePage key={`${props.file.url}${dark ? " dark" : ""}`} {...props} />;
}

function LargeImagePage({ file, image, label }: LargeImageProps) {
  const tokens = useTokens();
  const viewId = `large-image-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const page = useRef({ file, image, tokens });
  page.current = { file, image, tokens };
  const onRequest = useCallback((r: WebviewRequest) => {
    const respond = (status: number, type: string, body: string | Uint8Array) =>
      void stella.engine.webview.respond(r.rid, { status, headers: { "content-type": type }, body }).catch(() => {});
    const { file, image, tokens } = page.current;
    const name = new URL(r.url).pathname.replace(/^\/+/, "");
    if (name === "index.html") return respond(200, "text/html; charset=utf-8", pageHtml(image, tokens.c.background, tokens.dark));
    if (name !== "picture") return respond(404, "text/plain", "");
    void file.blob.arrayBuffer().then(
      (bytes) => respond(200, file.mimeType, new Uint8Array(bytes)),
      () => respond(500, "text/plain", ""),
    );
  }, []);
  return (
    <webview
      id={viewId}
      grow={1}
      minH={0}
      w="full"
      radius={radius.sm}
      label={label}
      url={PAGE_URL}
      protocols={PROTOCOLS}
      fill={tokens.c.background}
      onRequest={onRequest}
    />
  );
}
