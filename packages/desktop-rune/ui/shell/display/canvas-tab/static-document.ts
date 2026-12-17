import { readDriveFile } from "@/features/cloud/CloudFileSource";
import { documentAssets } from "@/features/cloud/document-assets";
import { bytesToBase64 } from "@/host/base64";
import { readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { embedRelativeHtmlAssets } from "@stella/contracts/html-relative-assets";

// This generation of iOS predates the frame-local native media server. Never
// put a bearer URL or a private file in a document that can execute code. A
// sandboxed static rendition gets no scripts, forms, nested frames or network.
const sandbox = (html: string) => {
  const policy = "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  const child = `<meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
  const srcdoc = child.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><iframe sandbox="" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${srcdoc}"></iframe>`;
};

const types: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg",
};

export async function staticDocument(html: string, path: string, signal: AbortSignal) {
  const epoch = readBackendAccountEpoch();
  const current = () => !signal.aborted && epoch === readBackendAccountEpoch();
  const assets = await documentAssets(path, html, signal);
  if (!assets || !current()) return html;
  let remaining = 8 * 1024 * 1024;
  const page = await embedRelativeHtmlAssets(html, assets.documentPath, async ({ path: source, kind }) => {
    const ext = /\.([a-z0-9]+)$/iu.exec(source)?.[1]?.toLowerCase() ?? "";
    const css = kind === "text" && ext === "css";
    const mime = types[ext];
    if ((!css && (kind === "text" || !mime)) || !current() || !remaining) return null;
    const linked = await assets.asset(source);
    if (!linked || !current() || !remaining) return null;
    const file = await readDriveFile(linked, Math.min(remaining, 4 * 1024 * 1024));
    if (!current() || file.truncated || file.bytes.length > remaining) return null;
    remaining -= file.bytes.length;
    return css ? new TextDecoder().decode(file.bytes) : `data:${mime};base64,${bytesToBase64(file.bytes)}`;
  }, signal);
  // A page with no registered media keeps its original behaviour.
  return current() && page !== html ? sandbox(page) : html;
}
