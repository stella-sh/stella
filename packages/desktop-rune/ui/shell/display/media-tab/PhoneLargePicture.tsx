import { useCallback, useEffect, useState } from "react";
import type { DisplayFileBlob } from "@/shared/hooks/use-display-file-data";
import type { WebviewMessage } from "../../../../host/rune-jsx/props";
import { useT } from "@/shared/i18n";
import { EmptyState } from "../../../kit";
import { phoneViewerPictures } from "../../phone";
import type { LargeImage } from "./LargeImageView";

/**
 * The phone viewer's pictures too long for the engine to draw (a side over 8,192 px, rune-image
 * MAX_SIDE: a full-page screenshot), as the desktop shows them (LargeImageView.tsx): a page fills
 * the stage's short way with the picture and scrolls the long one, a tap switches to one picture
 * pixel per page pixel and back, and a pinch zooms it. The phone's web view has no custom schemes,
 * so a Drive picture's page is a file beside the picture (ui/phone/viewer-pictures.ts writes it),
 * which may read the picture; any other picture is put inside its page. The page takes the touches
 * on it: paging from it goes by the filmstrip, and closing by the close button.
 */

export type PictureSize = { width: number; height: number };

/** The size of the picture in file `src` when it is too long for the engine to draw; null for every other, and off the phone. */
export function phoneOversize(src: string | null | undefined): PictureSize | null {
  return src ? (phoneViewerPictures()?.oversize?.(src) ?? null) : null;
}

type Given = { p: string; w: number; h: number; label: string };

/**
 * The page. Its picture is `given`, or else named by its address's fragment (`#p=<file>&w=&h=&label=`).
 * A picture it can't show is posted to its element (`stella:picture-failed`); one it shows, `stella:picture-shown`.
 */
const pageHtml = (given: Given | null) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6"><style>
html,body{margin:0;background:transparent}
body{display:flex;min-height:100vh;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
img{display:block;margin:auto;flex:none;-webkit-user-drag:none}
[data-fit=tall] img{width:min(100vw,var(--w));height:auto}
[data-fit=wide] img{height:min(100vh,var(--h));width:auto}
[data-fit=whole] img{max-width:100vw;max-height:100vh}
[data-actual] img{width:var(--w);height:var(--h);max-width:none;max-height:none}
</style></head><body><img alt=""><script>
const given=${given ? JSON.stringify(given).replace(/</gu, "\\u003c") : "null"},q=new URLSearchParams(location.hash.slice(1));
const root=document.documentElement,img=document.querySelector("img"),w=+(given?given.w:q.get("w"))||1,h=+(given?given.h:q.get("h"))||1;
const post=(type)=>{try{window.__stellaBridge&&window.__stellaBridge.post({type})}catch(e){}};
root.dataset.fit=h>w*2?"tall":w>h*2?"wide":"whole";
root.style.setProperty("--w",w+"px");root.style.setProperty("--h",h+"px");
img.alt=(given?given.label:q.get("label"))||"";
img.onerror=()=>post("stella:picture-failed");
img.onload=()=>post("stella:picture-shown");
img.onclick=(e)=>{const b=img.getBoundingClientRect(),x=(e.clientX-b.left)/b.width,y=(e.clientY-b.top)/b.height;
root.toggleAttribute("data-actual");const n=img.getBoundingClientRect();
window.scrollBy(n.left+x*n.width-e.clientX,n.top+y*n.height-e.clientY)};
img.src=(given?given.p:q.get("p"))||"";
</script></body></html>`;

/** The file page: written once, the same for every picture. */
const FILE_PAGE = pageHtml(null);

/** Where the page draws the picture at its fit in a stage of `frame`, so a small copy can sit just under it. */
export function largeLayout(frame: { w: number; h: number }, { width, height }: PictureSize): { x: number; y: number; w: number; h: number } {
  if (height > width * 2) {
    const w = Math.min(frame.w, width);
    return { x: (frame.w - w) / 2, y: 0, w, h: (w * height) / width };
  }
  if (width > height * 2) {
    const h = Math.min(frame.h, height);
    return { x: 0, y: (frame.h - h) / 2, w: (h * width) / height, h };
  }
  const k = Math.min(1, frame.w / width, frame.h / height);
  return { x: (frame.w - width * k) / 2, y: (frame.h - height * k) / 2, w: width * k, h: height * k };
}

const said = (m: WebviewMessage, type: string) => typeof m.data === "object" && m.data !== null && (m.data as { type?: unknown }).type === type;

/** A small copy of the picture (`under`), drawn where the page will draw the picture until it has. */
function UnderCopy({ src, size, frame }: { src: string; size: PictureSize; frame: { w: number; h: number } }) {
  if (!(frame.w > 0 && frame.h > 0)) return null;
  const at = largeLayout(frame, size);
  return <image src={src} fit="stretch" absolute={{ left: at.x, top: at.y }} w={at.w} h={at.h} radius={0} inert />;
}

function LargePage({ url, html, size, label, under, onFailed }: { url?: string; html?: string; size: PictureSize; label: string; under: string | null; onFailed: () => void }) {
  const [shown, setShown] = useState(false);
  const [frame, setFrame] = useState({ w: 0, h: 0 });
  const onMessage = useCallback(
    (m: WebviewMessage) => {
      if (said(m, "stella:picture-shown")) setShown(true);
      else if (said(m, "stella:picture-failed")) onFailed();
    },
    [onFailed],
  );
  return (
    <box grow={1} minH={0} w="full" clip={0} onSize={(s) => setFrame((was) => (was.w === s.w && was.h === s.h ? was : { w: s.w, h: s.h }))}>
      {under && !shown ? <UnderCopy src={under} size={size} frame={frame} /> : null}
      <webview grow={1} minH={0} w="full" h="full" {...(html !== undefined ? { html } : { url })} transparent label={label} onMessage={onMessage} />
    </box>
  );
}

/** The picture too long to draw in file `src` (a Drive picture on the phone), with its small copy `under` until it shows. */
export function PhoneLargePicture({ src, size, label, under = null }: { src: string; size: PictureSize; label: string; under?: string | null }) {
  const t = useT();
  const [failed, setFailed] = useState<string | null>(null);
  const page = phoneViewerPictures()?.largePage?.(src, FILE_PAGE) ?? null;
  const onFailed = useCallback(() => setFailed(src), [src]);
  if (!page || failed === src) return <EmptyState motif="unavailable" title={t("shell.display.media.imageUnavailable")} />;
  const fragment = new URLSearchParams({ p: src.slice(src.lastIndexOf("/") + 1), w: String(size.width), h: String(size.height), label }).toString();
  return <LargePage key={src} url={`${page}#${fragment}`} size={size} label={label} under={under && under !== src && !phoneOversize(under) ? under : null} onFailed={onFailed} />;
}

const base64Of = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};

/** The phone's picture too long to draw that isn't a Drive file on the phone (its bytes in JS): put inside its page. */
export function PhoneLargeBlob({ file, image, label, loading }: { file: DisplayFileBlob; image: LargeImage; label: string; loading: React.ReactNode }) {
  const t = useT();
  const [page, setPage] = useState<{ url: string; html: string | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void file.blob.arrayBuffer().then(
      (bytes) => {
        const p = `data:${file.mimeType || "image/png"};base64,${base64Of(new Uint8Array(bytes))}`;
        if (live) setPage({ url: file.url, html: pageHtml({ p, w: image.width, h: image.height, label }) });
      },
      () => live && setPage({ url: file.url, html: null }),
    );
    return () => {
      live = false;
    };
  }, [file, image.width, image.height, label]);
  const onFailed = useCallback(() => setFailed(file.url), [file.url]);
  const current = page?.url === file.url ? page : null;
  if (failed === file.url || (current && !current.html)) return <EmptyState motif="unavailable" title={t("shell.display.media.imageUnavailable")} />;
  if (!current?.html) return <>{loading}</>;
  return <LargePage key={file.url} html={current.html} size={image} label={label} under={null} onFailed={onFailed} />;
}