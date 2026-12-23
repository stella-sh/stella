import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { HtmlViewBundle } from "@stella/views/html-view";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { lookUpDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import { useT } from "@/shared/i18n";
import { nativeHtmlAllowed } from "@/platform/desktop/native-html";
import type { HtmlPageRequest, WebviewRequest } from "../../host/rune-jsx/props";
import { PageLoadingNote } from "./ViewOpenSurface";
import { ViewFailed } from "./ViewProblemNote";
import { gameSaveFile, keepGameSave, pinnedGameDocument } from "./pinned-game";
import { useIndexedOwner, type ViewDriveGrant } from "./view-drive-access";

const SCHEME = "stella-view-bundle";
const PROTOCOLS = [SCHEME];
// Never a view-index or chat payload. A document has the ceiling of a desktop HTML file; a game's raw assets stay out of
// its script's memory, so it gets more. Both as in the engine (html_page.rs).
const MAX_BYTES = 48 * 1024 * 1024;
const MAX_GAME_BYTES = 256 * 1024 * 1024;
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

const MAX_VERIFIED_LOCAL_HASHES = 32;
const verifiedLocalHashes = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

const rememberVerifiedLocalHash = (realFile: string, size: number, mtimeMs: number, sha256: string) => {
  verifiedLocalHashes.delete(realFile);
  verifiedLocalHashes.set(realFile, { size, mtimeMs, sha256 });
  if (verifiedLocalHashes.size > MAX_VERIFIED_LOCAL_HASHES) {
    verifiedLocalHashes.delete(verifiedLocalHashes.keys().next().value!);
  }
};

type BundleRead =
  | { bytes: Uint8Array<ArrayBuffer>; local: { realFile: string; size: number; mtimeMs: number } }
  | { bytes: Uint8Array<ArrayBuffer>; local: null };

async function localBytes(path: string, file: string, most: number): Promise<BundleRead> {
  // driveLocalCopy derives the filename from the account's Drive root. Also refuse intermediate
  // symlinks: a directory in that tree must not point at files outside it.
  const parts = path.split("/");
  const root = parts.reduce((p) => dirname(p), file);
  const realFile = await realpath(file);
  if (join(await realpath(root), ...parts) !== realFile) throw new Error("Not a Drive file");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > most) throw new Error("Invalid bundle");
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Incomplete bundle");
      offset += bytesRead;
    }
    return { bytes, local: { realFile, size: stat.size, mtimeMs: stat.mtimeMs } };
  } finally {
    await handle.close();
  }
}

async function bundleBytes(path: string, signal: AbortSignal, most: number): Promise<BundleRead> {
  let local = await lookUpDriveLocalCopy(path);
  signal.throwIfAborted();
  if (local?.state === "online-only") {
    local = await lookUpDriveLocalCopy(path, { download: true });
    signal.throwIfAborted();
  }
  if (local?.state === "here") return localBytes(path, local.path, most);
  const { url, sizeBytes } = await backendClient.call("drive.fileUrl", { path });
  if (!sizeBytes || sizeBytes > most) throw new Error("Invalid bundle");
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(60_000, sizeBytes / 1000))]) });
  if (!response.ok || Number(response.headers.get("content-length")) > most) throw new Error("Bundle unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== sizeBytes) throw new Error("Incomplete bundle");
  return { bytes, local: null };
}

/** Only a live, owned desktop tab. No page calls, Stella API, account data, picture handler,
 * helper credentials or signed URL; a game has storage, a file of its own on this computer. Answer only the pinned script or document via the
 * binary channel. The fallback WebView has an opaque origin and no network subresources. */
type Props = {
  /** The View or App showing it. */
  filePath: string;
  game?: boolean;
  bundle: HtmlViewBundle;
  id: string;
  title?: string;
  drive: ViewDriveGrant;
  /** Whether something is on screen (the page, or why it couldn't load), or it is loading and the caller's opening surface stays up. */
  onReady: (ready: boolean) => void;
};

/** `coverReady`: the cover draws whole the frame it mounts. Any other cover says so itself. */
export function HtmlBundleFrame({ cover, coverReady, ...props }: Props & { cover: ReactNode; coverReady: boolean }) {
  const owner = useIndexedOwner(props.drive);
  const { onReady } = props;
  useEffect(() => {
    if (owner === false && coverReady) onReady(true);
  }, [owner, coverReady, onReady]);
  if (owner === null) return <col grow={1} />;
  return owner ? <BundleDocument {...props} /> : cover;
}

function BundleDocument({ filePath, bundle, id, title, drive, game, onReady }: Props) {
  const t = useT();
  const [attempt, retry] = useState(0);
  const [failed, fail] = useState(false);
  const [painted, setPainted] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [native, setNative] = useState(() => nativeHtmlAllowed(["html-page-schemes", game ? "rune-game-v1" : "html-page-webgl2"]) && typeof stella.engine.htmlpage?.respond === "function");
  const [controller] = useState(() => new AbortController());
  const [epoch] = useState(readBackendAccountEpoch);
  const [instance] = useState(() => crypto.randomUUID());
  const nativeId = `bundle-${instance}-native`;
  const url = `${SCHEME}://localhost/${instance}/${attempt}`;
  const mountedRef = useRef(true);
  const allowed = () => mountedRef.current && epoch === readBackendAccountEpoch() && !controller.signal.aborted && drive.indexedOwner();
  // A native refusal can be asynchronous. Reuse the exact checked bytes in the WebView once instead
  // of downloading them again. Don't keep a second copy in a running (or minimised) tab.
  const startup = useRef<{ bytes: Uint8Array; expiry: ReturnType<typeof setTimeout> } | null>(null);
  const release = useCallback(() => {
    if (startup.current) clearTimeout(startup.current.expiry);
    startup.current = null;
  }, []);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controller.abort();
      release();
    };
  }, [controller, release]);

  useEffect(() => {
    onReady(painted || failed);
  }, [painted, failed, onReady]);

  // The person only sees that it couldn't load; the log says why. The native player isn't at fault, so Try again uses it.
  const failedRef = useRef(false);
  const refused = (reason: string) => {
    if (!allowed()) return;
    failedRef.current = true;
    console.warn(`[${game ? "rune-game" : "html-view"}] ${bundle.path} couldn't load: ${reason}`);
    fail(true);
  };
  const serve = async (request: HtmlPageRequest | WebviewRequest) => {
    const respond = (body?: Uint8Array) => {
      // Only adapt verified JS for a sandboxed WebView. The native player gets the exact module bytes.
      if (game && body && !native) body = pinnedGameDocument(body, gameSaveFile(filePath));
      const responseHeaders = !game ? headers
        : native ? { ...headers, "content-type": "text/javascript; charset=utf-8" }
        : { ...headers, "content-security-policy": GAME_POLICY };
      const response = body ? { status: 200, headers: responseHeaders, body } : { status: 404, body: "" };
      return native ? stella.engine.htmlpage.respond(nativeId, request.rid, game && body ? { ...response, save: gameSaveFile(filePath) } : response) : stella.engine.webview.respond(request.rid, response);
    };
    const get = "method" in request ? request.method === "GET" : native; // the engine requests only the document
    if (!get || request.scheme !== SCHEME || request.url !== url || !allowed()) return respond();
    const cached = startup.current?.bytes;
    if (cached && !native) {
      release();
      return respond(cached);
    }
    try {
      const { bytes, local } = await bundleBytes(bundle.path, controller.signal, game ? MAX_GAME_BYTES : MAX_BYTES);
      const cachedHash = local ? verifiedLocalHashes.get(local.realFile) : undefined;
      let sha256: string;
      if (cachedHash && cachedHash.size === local!.size && cachedHash.mtimeMs === local!.mtimeMs && cachedHash.sha256 === bundle.sha256) {
        sha256 = cachedHash.sha256;
      } else {
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        sha256 = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
        if (local && sha256 === bundle.sha256) {
          rememberVerifiedLocalHash(local.realFile, local.size, local.mtimeMs, sha256);
        }
      }
      if (allowed() && sha256 === bundle.sha256) {
        if (native) startup.current = { bytes, expiry: setTimeout(release, 30_000) };
        return respond(bytes);
      }
      refused("its bytes are not the ones it pins");
    } catch (e: unknown) {
      // Never fall through to loading a different version or exposing the failing URL to the page.
      refused(e instanceof Error ? e.message : String(e));
    }
    return respond();
  };
  // Same line as a synced game's (HtmlViewFrame), so a bug report says why this one restarted in the WebView.
  const leaveNative = (reason: string) => {
    if (!allowed() || failedRef.current) return;
    console.info(`[${game ? "rune-game" : "html-view"}] ${bundle.path} opens in the WebView: ${reason}`);
    setPainted(false);
    setWaiting(false);
    setNative(false);
  };
  if (failed) return <ViewFailed onRetry={() => { failedRef.current = false; setPainted(false); fail(false); retry(attempt + 1); }} />;
  if (native) {
    const Page = game ? "runegame" : "htmlpage";
    return (
      <><Page
        id={nativeId}
        grow={1}
        minH={0}
        w="full"
        label={title ?? t("shell.display.viewKit.view")}
        url={url}
        onPageRequest={(r) => void serve(r).catch((e: unknown) => leaveNative(`the native player did not take the bundle (${e instanceof Error ? e.message : String(e)})`))}
        onPageState={(e) => {
          if (e.state === "painted") {
            release();
            setPainted(true);
          } else if (e.state === "fallback") leaveNative(e.reason);
          else if (e.state === "waiting" || e.state === "resumed") setWaiting(e.state === "waiting");
        }}
      />{waiting ? <PageLoadingNote id={`${id}-loading`} /> : null}</>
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
      onLoad={(e) => {
        if (e.phase === "finished") setPainted(true);
      }}
      onCrashed={() => setPainted(true)}
      onRequest={(r) => void serve(r).catch(() => fail(true))}
      onMessage={(m) => {
        if (game && typeof m.data === "string" && allowed() && keepGameSave(gameSaveFile(filePath), m.data)) return;
        if (m.data !== "stella:bundle-boot-failed") return;
        // WK can fail transiently during a large script's first evaluation. A pinned, isolated
        // document has no host capabilities. Retry its startup at most once.
        if (attempt === 0) {
          setPainted(false);
          retry(1);
        } else fail(true);
      }}
    />
  );
}
