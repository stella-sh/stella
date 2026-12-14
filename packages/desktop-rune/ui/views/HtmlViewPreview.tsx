import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { viewSourceHash } from "@stella/views/paths";
import { platformCapabilities } from "@/platform/capabilities";
import { useTokens } from "../theme";
import { HtmlViewFrame, nativePageAllowed, type HtmlViewFrameProps } from "./HtmlViewFrame";
import { ownViewDrive } from "./view-drive-access";

type Props = Pick<HtmlViewFrameProps, "filePath" | "snapshot" | "theme" | "title"> & { width: number; height: number; scale: number; fallback: ReactNode };
const OFF_SCREEN: [number, number] = [-20_000, 0];
const MAX_BYTES = 8 * 1024 * 1024;
const pictures = new Map<string, string>();
let bytes = 0;
let serial = 0;

// Only one temporary WebView, even for a row of cards. A card that scrolls away drops its turn.
const waiting = new Set<() => void>();

async function capture(id: string): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "stella-view-card-"));
  try {
    const file = join(folder, "card.png");
    await stella.engine.control.screenshot(file, id);
    return `data:image/png;base64,${(await readFile(file)).toString("base64")}`;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

function remember(key: string, src: string) {
  pictures.set(key, src);
  bytes += src.length;
  while (bytes > MAX_BYTES && pictures.size) {
    const oldest = pictures.keys().next().value!;
    bytes -= pictures.get(oldest)!.length;
    pictures.delete(oldest);
  }
}

/** The desktop WebView floats above Rune: photograph it in its own window, never over the chat's scroll or press targets. */
function WebViewPicture({ filePath, snapshot, theme, title, width, height, fallback, cacheKey }: Props & { cacheKey: string }) {
  const tk = useTokens();
  const [src, setSrc] = useState(() => pictures.get(cacheKey));
  const [id, setId] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (src !== undefined) return;
    const start = () => {
      const hit = pictures.get(cacheKey);
      if (hit) setSrc(hit);
      else setId(`view-card-${++serial}`);
    };
    waiting.add(start);
    if (waiting.size === 1) start();
    return () => {
      const active = waiting.values().next().value === start;
      waiting.delete(start);
      if (active) waiting.values().next().value?.();
    };
  }, [cacheKey, src]);
  useEffect(() => {
    if (!id || src !== undefined) return;
    let disposed = false;
    const timeout = setTimeout(() => setSrc(""), 5000);
    const timer = shown ? setTimeout(() => {
      void capture(id).then((image) => {
        if (disposed) return;
        remember(cacheKey, image);
        setSrc(image);
      }, () => { if (!disposed) setSrc(""); });
    }, 300) : null;
    return () => {
      disposed = true;
      clearTimeout(timeout);
      if (timer) clearTimeout(timer);
    };
  }, [id, shown, cacheKey, src]);
  if (src) return <image src={src} w="full" h="full" fit="cover" inert />;
  if (!id || src === "") return fallback;
  return stella.windowPortal(
    <window id={id} kind="background" isolated title="Stella view preview" w={width} h={height} position={OFF_SCREEN} bg={tk.c.background} dark={theme.dark}>
      {/* Metal only makes a drawable readable when the frame requests a backdrop copy. Read the flat
          background below the page, not the page itself, so the snapshot stays sharp. */}
      <col w="full" h="full" fill={tk.c.background} backdropBlur={process.platform === "darwin" ? 1 : undefined}>
        <HtmlViewFrame id={`${id}-page`} filePath={filePath} snapshot={snapshot} theme={theme} title={title} still="webview" drive={ownViewDrive(filePath)} onShown={() => setShown(true)} />
      </col>
    </window>, id,
  );
}

export function HtmlViewPreview(props: Props) {
  const { filePath, snapshot, theme, title, width, height, scale } = props;
  const [id] = useState(() => `view-still-${++serial}`);
  const [refused, setRefused] = useState<string | null>(null);
  const hash = snapshot.sourceHash ?? viewSourceHash(snapshot.game ?? snapshot.html);
  const capture = !platformCapabilities.webChat && (!nativePageAllowed(snapshot) || refused === hash);
  const cacheKey = useMemo(() => {
    if (!capture) return null;
    // Data updates and saved selections change the picture without a new source version.
    const state = viewSourceHash(JSON.stringify([snapshot.data, snapshot.storage]));
    return JSON.stringify([filePath, hash, title, theme, state]);
  }, [capture, filePath, hash, title, theme, snapshot.data, snapshot.storage]);
  if (cacheKey) return <WebViewPicture key={cacheKey} {...props} cacheKey={cacheKey} />;
  return (
    <col absolute={{ left: 0, top: 0 }} w={width} h={height} scale={scale} origin={[0, 0]} inert>
      <HtmlViewFrame id={id} filePath={filePath} snapshot={snapshot} theme={theme} title={title} still={platformCapabilities.webChat ? "webview" : true} drive={ownViewDrive(filePath)} onPainted={(state) => { if (!state.native) setRefused(hash); }} />
    </col>
  );
}
