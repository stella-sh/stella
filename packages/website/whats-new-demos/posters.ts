/// <reference types="bun-types" />
// Captures each What's New demo's first frame as posters, from the built pages in a real Chrome:
//
// - posters/<id>-{wide,phone}-{full,reduce}.webp + posters/manifest.json: what stella.sh shows under
//   a demo's frame while its page comes across the network (dark, the site's look; 16:10 and the
//   1:1 phone frame). build.ts refuses to ship them once the scene's sources change.
// - packages/desktop-rune/ui/features/whats-new/demo-posters/*.webp + demo-posters.gen.ts: the same
//   first frames for the app's What's New (16:10, light and dark, its wide and narrow layouts), as
//   `demoPoster(id, theme, reduced, frameWidth)`.
//
// "full" is the frame a playing demo opens on; "reduce" is the frame it holds under reduced motion.
// Run it after changing a scene, the kit, or anything they draw from the app (the Stella mark, icons):
//
//   bun whats-new-demos/posters.ts [--chrome <path>]
//
// Needs Chrome or Chromium on this computer (found by itself, or --chrome / $CHROME). It is a
// development tool: neither the site's build nor the app's runs it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDemos, POSTER_MANIFEST, POSTERS_DIR, SITE_POSTERS, sitePosterFile, type PosterManifest } from "./build";

const HERE = import.meta.dir;
const APP_MODULE = path.resolve(HERE, "../../desktop-rune/ui/features/whats-new/demo-posters.gen.ts");
const APP_POSTERS = path.resolve(HERE, "../../desktop-rune/ui/features/whats-new/demo-posters");

// ---------- serving the built pages as stella.sh does ----------

/** The response headers public/_headers gives a path (Cloudflare's rules: `! Header` drops, later rules add). */
export function headersFor(urlPath: string): Record<string, string> {
  const rules = fs.readFileSync(path.resolve(HERE, "../public/_headers"), "utf8").split("\n");
  const out = new Map<string, string>();
  let matches = false;
  for (const raw of rules) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      const pattern = raw.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      matches = new RegExp(`^${pattern}$`).test(urlPath);
      continue;
    }
    if (!matches) continue;
    const line = raw.trim();
    if (line.startsWith("!")) {
      out.delete(line.slice(1).trim().toLowerCase());
      continue;
    }
    const i = line.indexOf(":");
    out.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return Object.fromEntries(out);
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".webp": "image/webp", ".css": "text/css" };

/**
 * Serves `dir` at /whats-new/demos/ with stella.sh's headers. `delay(path)` holds a response back
 * (ms) and `trickle` sends pages a few bytes at a time, to see a slow network's first frames.
 */
export function serveDemos(dir: string, opts: { delay?: (p: string) => number; trickle?: { bytes: number; everyMs: number }; extra?: Record<string, string> } = {}) {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const extra = opts.extra?.[url.pathname];
      if (extra !== undefined) return new Response(extra, { headers: { "content-type": "text/html; charset=utf-8" } });
      const prefix = "/whats-new/demos/";
      if (!url.pathname.startsWith(prefix)) return new Response("not found", { status: 404 });
      const file = path.join(dir, path.normalize(url.pathname.slice(prefix.length)));
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response("not found", { status: 404 });
      const headers = { ...headersFor(url.pathname), "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" };
      const wait = opts.delay?.(url.pathname) ?? 0;
      if (wait) await Bun.sleep(wait);
      const body = fs.readFileSync(file);
      const trickle = opts.trickle;
      if (!trickle || !file.endsWith(".html")) return new Response(body, { headers });
      const stream = new ReadableStream({
        async pull(c) {
          for (let i = 0; i < body.length; i += trickle.bytes) {
            c.enqueue(body.subarray(i, i + trickle.bytes));
            await Bun.sleep(trickle.everyMs);
          }
          c.close();
        },
      });
      return new Response(stream, { headers });
    },
  });
}

// ---------- a small Chrome DevTools Protocol client ----------

export function findChrome() {
  const named = process.argv.includes("--chrome") ? process.argv[process.argv.indexOf("--chrome") + 1] : process.env.CHROME;
  const candidates = [
    named,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found) throw new Error("posters: no Chrome or Chromium found; pass --chrome <path>");
  return found;
}

type Pending = { resolve(v: unknown): void; reject(e: Error): void };
type Message = { id?: number; method?: string; sessionId?: string; params?: unknown; result?: unknown; error?: { message: string; data?: string } };
/** The protocol events these tools listen to, with the parts of their params they read. */
export type Events = {
  "Page.loadEventFired": unknown;
  "Page.screencastFrame": { data: string; sessionId: number };
  "Runtime.exceptionThrown": { exceptionDetails?: { text?: string; exception?: { description?: string } } };
  "Log.entryAdded": { entry: { level: string; text: string; url?: string } };
};
export type Session = {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  on<K extends keyof Events>(method: K, fn: (params: Events[K]) => void): () => void;
};

export async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "whats-new-posters-"));
  const proc = Bun.spawn(
    [findChrome(), "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--hide-scrollbars", "--force-color-profile=srgb", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", "about:blank"],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = proc.stderr.getReader();
  let seen = "";
  let wsUrl = "";
  const deadline = Date.now() + 20_000;
  while (!wsUrl) {
    if (Date.now() > deadline) throw new Error(`posters: Chrome didn't start\n${seen}`);
    const { value, done } = await reader.read();
    if (done) throw new Error(`posters: Chrome exited\n${seen}`);
    seen += new TextDecoder().decode(value);
    wsUrl = /DevTools listening on (ws:\/\/\S+)/.exec(seen)?.[1] ?? "";
  }
  void (async () => { while (!(await reader.read()).done); })();
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("posters: couldn't reach Chrome")); });
  let next = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data)) as Message;
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`));
      else p?.resolve(msg.result);
      return;
    }
    for (const fn of listeners.get(`${msg.sessionId ?? ""}|${msg.method}`) ?? []) fn(msg.params);
  };
  const session = (sessionId?: string): Session => ({
    send(method, params = {}) {
      const id = ++next;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve: resolve as (v: unknown) => void, reject }));
    },
    on(method, fn) {
      const key = `${sessionId ?? ""}|${method}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      const listener = fn as (p: unknown) => void;
      listeners.get(key)!.add(listener);
      return () => void listeners.get(key)!.delete(listener);
    },
  });
  const browser = session();
  return {
    browser,
    /** A fresh tab with its own session, closed by `close()`. */
    async tab() {
      const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const s = session(sessionId);
      await s.send("Page.enable");
      await s.send("Runtime.enable");
      return { s, close: () => browser.send("Target.closeTarget", { targetId }) };
    },
    async close() {
      ws.close();
      proc.kill();
      await proc.exited;
      // Chrome's helpers can still be writing into the profile for a moment after it exits.
      await Bun.sleep(300);
      for (let i = 0; i < 20 && fs.existsSync(profile); i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch { await Bun.sleep(100); }
      }
    },
  };
}

export async function evaluate<T>(s: Session, expression: string): Promise<T> {
  const r = await s.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}

// ---------- capturing ----------

type Shot = { id: string; theme: "dark" | "light"; reduced: boolean; w: number; h: number; scale: number; quality: number };
type Camera = { x: number; y: number; w: number; h: number };
type Captured = { img: Buffer; tiny: string; camera: Camera; narrowBelow: number; narrow: boolean };
/** Width of the tiny poster the site inlines, in device pixels: there from the page's first paint. */
const TINY_W = 40;

async function capture(chrome: Awaited<ReturnType<typeof launchChrome>>, origin: string, shot: Shot): Promise<Captured> {
  const { s, close } = await chrome.tab();
  try {
    const errors: string[] = [];
    s.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception"));
    s.on("Log.entryAdded", (p) => { if (p.entry.level === "error" && !String(p.entry.url ?? "").endsWith("/favicon.ico")) errors.push(`${p.entry.text} ${p.entry.url ?? ""}`); });
    await s.send("Log.enable");
    await s.send("Emulation.setDeviceMetricsOverride", { width: shot.w, height: shot.h, deviceScaleFactor: shot.scale, mobile: false });
    await s.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: shot.reduced ? "reduce" : "no-preference" }] });
    // The first frame, held: `play=on-show` keeps the scene on frame 0 until it's told to play (never,
    // here), and the document timeline stops at 0 for anything else that runs on it.
    await s.send("Animation.enable");
    await s.send("Animation.setPlaybackRate", { playbackRate: 0 });
    const url = `${origin}/whats-new/demos/${shot.id}.html?theme=${shot.theme}&motion=${shot.reduced ? "reduce" : "full"}&play=on-show`;
    const loaded = new Promise((r) => { const off = s.on("Page.loadEventFired", () => { off(); r(undefined); }); });
    await s.send("Page.navigate", { url });
    await loaded;
    const flag = shot.reduced ? "done" : "demoReady";
    const ok = await evaluate<boolean>(s, `new Promise((r) => { const t = Date.now(); (function poll() { if (document.documentElement.dataset.${flag}) return requestAnimationFrame(() => requestAnimationFrame(() => r(true))); if (Date.now() - t > 8000) return r(false); setTimeout(poll, 16); })(); })`);
    if (!ok || errors.length) throw new Error(`posters: ${url} never reached its first frame${errors.length ? `:\n${errors.join("\n")}` : ""}`);
    const info = await evaluate<{ camera?: string; narrowBelow?: string }>(s, "({ camera: document.documentElement.dataset.camera, narrowBelow: document.documentElement.dataset.narrowBelow })");
    const narrowBelow = Number(info.narrowBelow);
    if (!info.camera || !Number.isFinite(narrowBelow)) throw new Error(`posters: ${shot.id} doesn't say its camera and narrowBelow (kit/index.ts sets both on <html>)`);
    const { data } = await s.send<{ data: string }>("Page.captureScreenshot", { format: "webp", quality: shot.quality, captureBeyondViewport: false });
    const tiny = await s.send<{ data: string }>("Page.captureScreenshot", { format: "webp", quality: 60, clip: { x: 0, y: 0, width: shot.w, height: shot.h, scale: TINY_W / (shot.w * shot.scale) } });
    return { img: Buffer.from(data, "base64"), tiny: `data:image/webp;base64,${tiny.data}`, camera: JSON.parse(info.camera) as Camera, narrowBelow, narrow: shot.w < narrowBelow };
  } finally {
    await close();
  }
}

/** The page inside the app's What's New frame at its largest (ReleaseHistory: 600×375 less its 1pt inset). */
const APP_FRAME = { w: 598, h: 373, scale: 2 };
/** The site's 16:10 poster: any 16:10 frame on the wide layout shows this picture, scaled. */
const SITE_WIDE = { w: 960, h: 600, scale: 2 };
/**
 * A frame narrower than the scene's narrowBelow shows the 420-wide narrow window (kit/index.ts),
 * scaled to fit, so one capture just under it is every narrow frame of that shape.
 */
const narrowSide = (narrowBelow: number, cap: number) => Math.min(cap, Math.ceil(narrowBelow) - 1);

const appPosterFile = (id: string, theme: string, motion: string, layout: string) => `${id}-${theme}-${motion}-${layout}.webp`;

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "whats-new-demos-"));
  const built = await buildDemos({ out: tmp });
  const server = serveDemos(tmp);
  const chrome = await launchChrome();
  const origin = `http://127.0.0.1:${server.port}`;
  const manifest: PosterManifest = { scenes: {} };
  fs.rmSync(POSTERS_DIR, { recursive: true, force: true });
  fs.mkdirSync(POSTERS_DIR, { recursive: true });
  fs.rmSync(APP_POSTERS, { recursive: true, force: true });
  fs.mkdirSync(APP_POSTERS, { recursive: true });
  const app: { id: string; theme: string; motion: string; layout: string; file: string }[] = [];
  try {
    for (const id of built.scenes) {
      // The wide capture first: it tells the scene's camera and where its narrow layout starts.
      const first = await capture(chrome, origin, { id, theme: "dark", reduced: false, ...SITE_WIDE, quality: 80 });
      if (first.narrow) throw new Error(`posters: ${id}'s camera is too wide for the ${SITE_WIDE.w}px capture`);
      const { camera, narrowBelow } = first;
      const tiny: PosterManifest["scenes"][string]["tiny"] = {};
      for (const variant of SITE_POSTERS) {
        const [layout, motion] = variant.split("-") as ["wide" | "phone", "full" | "reduce"];
        const side = narrowSide(narrowBelow, 400);
        const size = layout === "wide" ? SITE_WIDE : { w: side, h: side, scale: 3 };
        const shot = variant === "wide-full" ? first : await capture(chrome, origin, { id, theme: "dark", reduced: motion === "reduce", ...size, quality: 80 });
        fs.writeFileSync(path.join(POSTERS_DIR, sitePosterFile(id, variant)), shot.img);
        tiny[variant] = shot.tiny;
      }
      for (const theme of ["dark", "light"] as const) {
        for (const motion of ["full", "reduce"] as const) {
          const reduced = motion === "reduce";
          const w = narrowSide(narrowBelow, APP_FRAME.w);
          const sizes = APP_FRAME.w >= narrowBelow ? { wide: APP_FRAME, narrow: { w, h: Math.round((w * APP_FRAME.h) / APP_FRAME.w), scale: Math.min(3, (APP_FRAME.w * APP_FRAME.scale) / w) } } : { narrow: APP_FRAME };
          for (const [layout, size] of Object.entries(sizes)) {
            const { img } = await capture(chrome, origin, { id, theme, reduced, ...size, quality: 75 });
            const file = appPosterFile(id, theme, motion, layout);
            fs.writeFileSync(path.join(APP_POSTERS, file), img);
            app.push({ id, theme, motion, layout, file });
          }
        }
      }
      manifest.scenes[id] = { source: built.source[id]!, camera, narrowBelow, tiny };
      console.log(`posters: ${id}`);
    }
  } finally {
    await chrome.close();
    server.stop(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  fs.writeFileSync(POSTER_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  const name = (i: number) => `p${i}`;
  const entries = new Map<string, Record<string, string>>();
  app.forEach((a, i) => {
    const key = `${a.id}/${a.theme}/${a.motion}`;
    entries.set(key, { ...entries.get(key), [a.layout]: name(i) });
  });
  fs.writeFileSync(
    APP_MODULE,
    `// Generated by packages/website/whats-new-demos/posters.ts; don't edit. Each What's New demo's first
// frame, shown while its page comes across the network: "full" is the frame a playing demo opens on,
// "reduce" the one it holds under reduced motion. Below a scene's narrowBelow the page lays out the
// narrow window, which looks the same at every narrower 16:10 size.

${app.map((a, i) => `import ${name(i)} from "./demo-posters/${a.file}";`).join("\n")}

const NARROW_BELOW: Record<string, number> = ${JSON.stringify(Object.fromEntries(Object.entries(manifest.scenes).map(([id, m]) => [id, m.narrowBelow])))};

const POSTERS: Record<string, { wide?: string; narrow?: string }> = {
${[...entries].map(([k, v]) => `  ${JSON.stringify(k)}: { ${Object.entries(v).map(([l, n]) => `${l}: ${n}`).join(", ")} },`).join("\n")}
};

/** The poster for a demo page \`frameWidth\` points wide (the app's largest, ${APP_FRAME.w}, when left out). */
export function demoPoster(id: string, theme: "light" | "dark", reduced: boolean, frameWidth = ${APP_FRAME.w}): string | undefined {
  const posters = POSTERS[\`\${id}/\${theme}/\${reduced ? "reduce" : "full"}\`];
  const narrowBelow = NARROW_BELOW[id];
  if (!posters || narrowBelow === undefined) return undefined;
  return frameWidth < narrowBelow ? posters.narrow : posters.wide;
}
`,
  );
  const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)} KB`;
  const size = (dir: string) => fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  console.log(`posters → site ${kb(size(POSTERS_DIR))}, app ${kb(size(APP_POSTERS))} in ${app.length} images + ${kb(fs.statSync(APP_MODULE).size)} module`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
