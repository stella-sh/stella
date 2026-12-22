import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { runeGameDocument, type HtmlViewBundle } from "@stella/views/html-view";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { lookUpDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import { useT } from "@/shared/i18n";
import { nativeHtmlAllowed } from "@/platform/desktop/native-html";
import type { HtmlPageRequest, WebviewRequest } from "../../host/rune-jsx/props";
import { ViewFailed } from "./ViewProblemNote";
import { useIndexedOwner, type ViewDriveGrant } from "./view-drive-access";

const SCHEME = "stella-view-bundle";
const PROTOCOLS = [SCHEME];
const MAX_BYTES = 48 * 1024 * 1024; // same ceiling as a desktop HTML file, never a view-index or chat payload
const POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data:; worker-src data: blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
// A game may fetch its own bundled `// @rune/asset` files, as in the native player. Both schemes hold only bytes the
// game already has: no origin, network or file becomes reachable.
const GAME_POLICY = `${POLICY}; connect-src data: blob:`;
// A sandboxed script error often leaves an unresponsive poster and no usable stack. Offer the
// standard retry UI only for a boot failure; don't terminate a running game for a handler error.
// This is the only signal we listen for. It conveys no authority even if the document sends it.
const BOOT_GUARD = `(() => {
  const failed = () => window.__stellaBridge.post("stella:bundle-boot-failed");
  window.addEventListener("error", failed, { once: true });
  window.addEventListener("load", () => window.removeEventListener("error", failed), { once: true });
})();`;
const headers = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": POLICY,
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

async function localBytes(path: string, file: string) {
  // driveLocalCopy derives the filename from the account's Drive root. Also refuse intermediate
  // symlinks: a directory in that tree must not point at files outside it.
  const parts = path.split("/");
  const root = parts.reduce((p) => dirname(p), file);
  if (join(await realpath(root), ...parts) !== (await realpath(file))) throw new Error("Not a Drive file");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw new Error("Invalid bundle");
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Incomplete bundle");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function bundleBytes(path: string, signal: AbortSignal) {
  const local = await lookUpDriveLocalCopy(path);
  signal.throwIfAborted();
  if (local?.state === "here") return localBytes(path, local.path);
  const { url, sizeBytes } = await backendClient.call("drive.fileUrl", { path });
  if (!sizeBytes || sizeBytes > MAX_BYTES) throw new Error("Invalid bundle");
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("Bundle unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== sizeBytes) throw new Error("Incomplete bundle");
  return bytes;
}

/** Only a live, owned desktop tab. No page calls, Stella API, account data, storage, picture
 * handler, helper credentials or signed URL. Answer only the pinned script or document via the
 * binary channel. The fallback WebView has an opaque origin and no network subresources. */
type Props = { game?: boolean; bundle: HtmlViewBundle; id: string; title?: string; drive: ViewDriveGrant };

export function HtmlBundleFrame({ cover, ...props }: Props & { cover: ReactNode }) {
  const owner = useIndexedOwner(props.drive);
  if (owner === null) return <col grow={1} />;
  return owner ? <BundleDocument {...props} /> : cover;
}

function BundleDocument({ bundle, id, title, drive, game }: Props) {
  const t = useT();
  const [attempt, retry] = useState(0);
  const [failed, fail] = useState(false);
  const [native, setNative] = useState(() => nativeHtmlAllowed(["html-page-schemes", game ? "rune-game-v1" : "html-page-webgl2"]) && typeof stella.engine.htmlpage?.respond === "function");
  const [controller] = useState(() => new AbortController());
  const [epoch] = useState(readBackendAccountEpoch);
  const [instance] = useState(() => crypto.randomUUID());
  const nativeId = `bundle-${instance}-native`;
  const url = `${SCHEME}://localhost/${instance}/${attempt}`;
  const allowed = () => epoch === readBackendAccountEpoch() && !controller.signal.aborted && drive.indexedOwner();
  // A native refusal can be asynchronous. Reuse the exact checked bytes in the WebView once instead
  // of downloading them again. Don't keep a second copy in a running (or minimised) tab.
  const startup = useRef<{ bytes: Uint8Array; expiry: ReturnType<typeof setTimeout> } | null>(null);
  const release = useCallback(() => {
    if (startup.current) clearTimeout(startup.current.expiry);
    startup.current = null;
  }, []);
  useEffect(() => () => {
    controller.abort();
    release();
  }, [controller, release]);

  const serve = async (request: HtmlPageRequest | WebviewRequest) => {
    const respond = (body?: Uint8Array) => {
      // Only adapt verified JS for a sandboxed WebView. The native player gets the exact module bytes.
      if (game && body && !native) {
        const script = new TextDecoder("utf-8", { fatal: true }).decode(body);
        body = new TextEncoder().encode(runeGameDocument(script));
      }
      const responseHeaders = !game ? headers
        : native ? { ...headers, "content-type": "text/javascript; charset=utf-8" }
        : { ...headers, "content-security-policy": GAME_POLICY };
      const response = body ? { status: 200, headers: responseHeaders, body } : { status: 404, body: "" };
      return native ? stella.engine.htmlpage.respond(nativeId, request.rid, response) : stella.engine.webview.respond(request.rid, response);
    };
    const get = "method" in request ? request.method === "GET" : native; // the engine requests only the document
    if (!get || request.scheme !== SCHEME || request.url !== url || !allowed()) return respond();
    const cached = startup.current?.bytes;
    if (cached && !native) {
      release();
      return respond(cached);
    }
    try {
      const bytes = await bundleBytes(bundle.path, controller.signal);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (allowed() && Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") === bundle.sha256) {
        if (native) startup.current = { bytes, expiry: setTimeout(release, 30_000) };
        return respond(bytes);
      }
    } catch {
      // Never fall through to loading a different version or exposing the failing URL to the page.
    }
    if (allowed()) fail(true);
    return respond();
  };
  // Same line as a synced game's (HtmlViewFrame), so a bug report says why this one restarted in the WebView.
  const leaveNative = (reason: string) => {
    if (!allowed()) return;
    console.info(`[${game ? "rune-game" : "html-view"}] ${bundle.path} opens in the WebView: ${reason}`);
    setNative(false);
  };
  if (failed) return <ViewFailed onRetry={() => { fail(false); retry(attempt + 1); }} />;
  if (native) {
    const Page = game ? "runegame" : "htmlpage";
    return (
      <Page
        id={nativeId}
        grow={1}
        minH={0}
        w="full"
        label={title ?? t("shell.display.viewKit.view")}
        url={url}
        onPageRequest={(r) => void serve(r).catch((e: unknown) => leaveNative(`the native player did not take the bundle (${e instanceof Error ? e.message : String(e)})`))}
        onPageState={(e) => {
          if (e.state === "painted") release();
          else if (e.state === "fallback") leaveNative(e.reason);
        }}
      />
    );
  }
  return (
    <webview
      id={id}
      grow={1}
      minH={0}
      w="full"
      label={title ?? t("shell.display.viewKit.view")}
      url={url}
      protocols={PROTOCOLS}
      preload={BOOT_GUARD}
      onRequest={(r) => void serve(r).catch(() => fail(true))}
      onMessage={(m) => {
        if (m.data !== "stella:bundle-boot-failed") return;
        // WK can fail transiently during a large script's first evaluation. A pinned, isolated
        // document has no host capabilities or persistent state. Retry its startup at most once.
        if (attempt === 0) retry(1);
        else fail(true);
      }}
    />
  );
}
