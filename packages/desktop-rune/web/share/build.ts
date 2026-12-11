// The page a shared Stella View opens on: the share Worker (workers/canvas-share) serves `page.html`
// from its static assets for each `/c/<slug>` that is a view, with the view's version written in.
// bun packages/desktop-rune/web/share/build.ts [--out <dir>] [--no-minify]
// (workers/canvas-share: `bun run build:view`, which deploys and `wrangler dev` need first.)

import fs from "node:fs";
import path from "node:path";
import { VIEW_SHARE_ASSET_PREFIX, VIEW_SHARE_META_MARKER, VIEW_SHARE_OG_IMAGE_PATH, VIEW_SHARE_PAGE_PATH, VIEW_SHARE_PAYLOAD_MARKER, VIEW_SHARE_TITLE_MARKER } from "@stella/contracts/view-share";
import { font } from "../../ui/theme/scale";
import { buildFonts, buildViewWorker, REPO, viteCompat, WEB, webPlugin } from "../build-plugin";

const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const outRoot = path.resolve(flag("--out") ?? path.join(REPO, "workers", "canvas-share", "view-assets"));
const minify = !process.argv.includes("--no-minify");
const prefix = VIEW_SHARE_ASSET_PREFIX.replace(/^\/|\/$/gu, "");
const outDir = path.join(outRoot, prefix);

process.env.STELLA_UI_BASE_URL = VIEW_SHARE_ASSET_PREFIX;

const startedAt = Date.now();
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const viewWorkerFile = await buildViewWorker(outDir, minify);
const page = await Bun.build({
  entrypoints: [path.join(WEB, "share", "entry.ts")],
  outdir: outDir,
  target: "browser",
  format: "esm",
  splitting: true,
  minify,
  sourcemap: "none",
  naming: "[name]-[hash].[ext]",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "import.meta.hot": "undefined",
    "import.meta.env.VITE_STELLA_WEB_BUILD": JSON.stringify("1"),
    __STELLA_VIEW_WORKER__: JSON.stringify(viewWorkerFile),
  },
  plugins: [webPlugin, viteCompat],
  metafile: true,
  throw: false,
});
const entry = page.outputs.find((o) => o.kind === "entry-point");
if (!page.success || !entry) {
  for (const log of page.logs) console.error(String(log));
  throw new Error("The shared view page build failed.");
}
const { css: fontCss } = await buildFonts(outDir, ".");
const at = (file: string) => `${VIEW_SHARE_ASSET_PREFIX}${path.relative(outDir, file).split(path.sep).join("/").replace(/^\.\//u, "")}`;
// Only preload the primary UI sans face (Manrope); specialty/mono faces stay in fonts.css and load on demand.
const fontFiles = fs.readdirSync(outDir).filter((f) => /^manrope-.*\.woff2$/iu.test(f));
const wasmFile = fs.readdirSync(outDir).find((f) => /^psychoscript_web_bg-.*\.wasm$/iu.test(f));

// Preload every static JS chunk the entry imports plus the view worker so they download in parallel with the WASM.
const outputs = page.metafile?.outputs ?? {};
const entryKey = Object.keys(outputs).find((k) => path.resolve(outDir, k) === entry.path);
const preloadChunks = new Set<string>();
const visitChunk = (key: string) => {
  for (const dep of outputs[key]?.imports ?? []) {
    if (dep.kind !== "import-statement" || !(dep.path in outputs)) continue;
    const relPath = path.relative(outDir, path.resolve(outDir, dep.path)).split(path.sep).join("/");
    if (!preloadChunks.has(relPath)) {
      preloadChunks.add(relPath);
      visitChunk(dep.path);
    }
  }
};
if (entryKey) visitChunk(entryKey);

const headPreloads = [
  ...fontFiles.map((f) => `    <link rel="preload" as="font" type="font/${path.extname(f).slice(1)}" crossorigin href="${VIEW_SHARE_ASSET_PREFIX}${f}" />`),
  ...(wasmFile ? [`    <link rel="preload" as="fetch" crossorigin href="${VIEW_SHARE_ASSET_PREFIX}${wasmFile}" />`] : []),
  `    <link rel="modulepreload" crossorigin href="${VIEW_SHARE_ASSET_PREFIX}${viewWorkerFile}" />`,
  ...[...preloadChunks].map((f) => `    <link rel="modulepreload" crossorigin href="${VIEW_SHARE_ASSET_PREFIX}${f}" />`),
].join("\n");

// The page before its script runs: the share page's own colours (SharedViewPage's "custom" theme
// background, so nothing flashes when it takes over) and, over it, the view's title with a quiet
// loading line until the view first draws (SharedViewPage removes #boot). Phones on a slow network
// spend a few seconds fetching the engine; this is what they see instead of a blank page.
const BOOT_CSS = [
  `:root{--rune-sans:"${font.sans}","Manrope Fallback",system-ui,-apple-system,sans-serif;--rune-mono:"${font.mono}",ui-monospace,SFMono-Regular,Menlo,monospace;--bg:#fff;--fg:#0b0b0d;--line:rgba(11,11,13,.08);--run:rgba(11,11,13,.32)}`,
  "@media (prefers-color-scheme:dark){:root{--bg:#1c1c1e;--fg:#f4f4f5;--line:rgba(255,255,255,.1);--run:rgba(255,255,255,.42)}}",
  "html,body{margin:0;height:100%}body{background:var(--bg)}#root{height:100%;display:flex}",
  "#boot{position:fixed;inset:0;background:var(--bg);display:flex;justify-content:center}",
  ".boot-col{box-sizing:border-box;width:100%;max-width:960px;padding:24px 20px}",
  ".boot-title{font:600 20px/1.3 var(--rune-sans);letter-spacing:-.01em;color:var(--fg);overflow-wrap:anywhere;max-width:640px}",
  ".boot-bar{position:relative;overflow:hidden;margin-top:16px;width:120px;height:2px;border-radius:1px;background:var(--line)}",
  ".boot-bar::after{content:\"\";position:absolute;inset:0;width:40%;border-radius:1px;background:var(--run);animation:boot 1.1s cubic-bezier(.45,0,.55,1) infinite}",
  "@keyframes boot{from{transform:translateX(-100%)}to{transform:translateX(250%)}}",
  "@media (prefers-reduced-motion:reduce){.boot-bar::after{animation:none;width:100%;opacity:.5}}",
  // If the page's script never arrives (a dropped connection, a blocked file), a way out after 20 s.
  ".boot-slow{margin:20px 0 0;font:400 14px/1.4 var(--rune-sans);color:var(--fg);opacity:0;visibility:hidden;animation:boot-slow 0s 20s forwards}.boot-slow a{color:inherit}",
  "@keyframes boot-slow{to{opacity:.6;visibility:visible}}",
].join("");

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="color-scheme" content="light dark" />
    <title>${VIEW_SHARE_TITLE_MARKER}</title>
    <link rel="icon" type="image/svg+xml" href="${VIEW_SHARE_ASSET_PREFIX}stella-logo.svg" />
${headPreloads}
    <link rel="stylesheet" href="${at(path.join(outDir, fontCss))}" />
    ${VIEW_SHARE_META_MARKER}
    <style>${BOOT_CSS}</style>
    ${VIEW_SHARE_PAYLOAD_MARKER}
    <script type="module" src="${at(entry.path)}"></script>
  </head>
  <body>
    <div id="root"></div>
    <div id="boot"><div class="boot-col"><div class="boot-title" aria-hidden="true">${VIEW_SHARE_TITLE_MARKER}</div><div class="boot-bar" aria-hidden="true"></div><p class="boot-slow">Still loading. <a href="">Reload</a></p></div></div>
  </body>
</html>
`;
fs.writeFileSync(path.join(outRoot, VIEW_SHARE_PAGE_PATH.replace(/^\//u, "")), html);
fs.copyFileSync(path.join(REPO, "packages", "desktop-rune", "public", "stella-logo.svg"), path.join(outDir, "stella-logo.svg"));
// A public link's preview picture: og-view.png beside this script (1200×630; the share page's own
// screenshots of two views beside "Made with Stella", in stella.sh's og style).
fs.copyFileSync(path.join(WEB, "share", "og-view.png"), path.join(outRoot, VIEW_SHARE_OG_IMAGE_PATH.replace(/^\//u, "")));
// Every file but the page and the preview picture is named by its content: cache it for good.
fs.writeFileSync(
  path.join(outRoot, "_headers"),
  `${VIEW_SHARE_ASSET_PREFIX}*\n  Cache-Control: public, max-age=31536000, immutable\n  X-Content-Type-Options: nosniff\n${VIEW_SHARE_PAGE_PATH}\n  Cache-Control: no-cache\n${VIEW_SHARE_OG_IMAGE_PATH}\n  Cache-Control: public, max-age=86400\n  X-Content-Type-Options: nosniff\n`,
);

let bytes = 0;
let files = 0;
for (const f of fs.readdirSync(outDir, { recursive: true }) as string[]) {
  const stat = fs.statSync(path.join(outDir, f));
  if (stat.isFile()) {
    bytes += stat.size;
    files += 1;
  }
}
console.log(`[view-share] ${files} files, ${(bytes / 1024 / 1024).toFixed(2)} MB in ${Date.now() - startedAt}ms → ${outRoot}`);
