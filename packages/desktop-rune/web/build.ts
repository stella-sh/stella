// The web build of ui/ (stella.sh/chat's /chat-app): the Rune UI on the DOM host (web/dom), in its
// web page (web/index.html, public/, fonts, canvas host), with the web env.
// bun packages/desktop-rune/web/build.ts [--out <dir>] [--script-src <source>]... [--no-minify] [--no-static-home] [--metafile <file>]

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CANVAS_HOST_FILE, CANVAS_HOST_HTML } from "@stella/contracts/canvas-host";
import { webBuildEnv } from "./build-env";
import { getThemeById, resolveThemeColors } from "@stella/theme";
import { Icons, withStroke } from "../ui/kit/icons";
import { buildTokens } from "../ui/theme/tokens";
import { STATIC_HOME_LOOK_KEY, staticHomeLook, type StaticHomeLook } from "./static-home/palette";
import { buildFonts, buildViewWorker, REPO, RUNE, viteCompat, WEB, webPlugin } from "./build-plugin";

const ASSETS = "assets";
const LAUNCH_RESCUE = /    <div id="stella-launch"[\s\S]*?<script src="[^"\n]*\/stella-launch-rescue\.js"><\/script>\s*/;
const LAUNCH_DEAD_CSS = /\s*@font-face\s*\{\s*font-family:\s*"Mona Sans Launch"[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*\.stella-launch__btn[\s\S]*?\}\s*\}/;
const MINI_BOOT_MARKUP = /\s*<div id="stella-mini-boot"[\s\S]*?<\/div>\s*<\/div>/;
const INBOX_TRAY_SVG = `<g fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 13.5h4.6l1.6 2.6h4.6l1.6-2.6h4.6"/><path d="M6.2 5.5h11.6l2.7 8v4.3a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7v-4.3l2.7-8z"/></g>`;

const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const outDir = path.resolve(flag("--out") ?? path.join(REPO, "packages", "website", "public", "chat-app"));
const scriptSources = process.argv.flatMap((arg, i) => (arg === "--script-src" && process.argv[i + 1] ? [process.argv[i + 1]!] : []));

const env = webBuildEnv(RUNE);
for (const [k, v] of Object.entries(env)) if (k.startsWith("VITE_") && typeof v === "string") process.env[k] = v;
process.env.STELLA_LAUNCHER = "1";
process.env.STELLA_UI_BASE_URL = "./";

const startedAt = Date.now();
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, ASSETS), { recursive: true });

// A Stella View's worker (web/views/view-worker.ts) is its own bundle beside the app's chunks; the app
// finds it by the name defined below.
const viewWorkerFile = await buildViewWorker(path.join(outDir, ASSETS), !process.argv.includes("--no-minify"));

const app = await Bun.build({
  entrypoints: [path.join(WEB, "entry.ts")],
  outdir: outDir,
  target: "browser",
  format: "esm",
  splitting: true,
  minify: !process.argv.includes("--no-minify"),
  sourcemap: "none",
  naming: { entry: `${ASSETS}/[name]-[hash].[ext]`, chunk: `${ASSETS}/[name]-[hash].[ext]`, asset: `${ASSETS}/[name]-[hash].[ext]` },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "import.meta.hot": "undefined",
    "import.meta.env.VITE_STELLA_WEB_BUILD": JSON.stringify("1"),
    __STELLA_VIEW_WORKER__: JSON.stringify(viewWorkerFile),
    // The component gallery is a desktop development page (ui/App.tsx); the web never shows it.
    "process.env.STELLA_RUNE_GALLERY": "undefined",
  },
  plugins: [webPlugin, viteCompat],
  metafile: true,
  throw: false,
});
if (!app.success) {
  for (const log of app.logs) console.error(String(log));
  throw new Error("The Rune web build failed.");
}

const { css: fontCssFile, emitFile } = await buildFonts(outDir, ASSETS);
const metafileOut = flag("--metafile");
if (metafileOut) fs.writeFileSync(path.resolve(metafileOut), JSON.stringify(app.metafile));

const rel = (file: string) => path.relative(outDir, file).split(path.sep).join("/");
const entry = app.outputs.find((o) => o.kind === "entry-point");
if (!entry) throw new Error("The build produced no entry.");

/**
 * Every chunk the first screen waits for: the entry, the modules entry.ts always imports while it
 * boots (ui/App, the per-user renderer switch) and everything those import statically. index.html
 * preloads them all at once; left to the module loader they arrive in three round trips, each
 * level found only once the one above it has downloaded.
 */
function bootChunks(): string[] {
  const outputs = app.metafile?.outputs ?? {};
  const fileOf = (key: string) => path.resolve(outDir, key);
  const keyOf = (file: string) => Object.keys(outputs).find((key) => fileOf(key) === file);
  const bootModules = new Set([path.join(path.dirname(WEB), "ui", "App.tsx")]);
  const roots = [keyOf(entry!.path), ...Object.entries(outputs).filter(([, o]) => o.entryPoint && bootModules.has(path.resolve(o.entryPoint))).map(([key]) => key)];
  if (roots.length !== 1 + bootModules.size || roots.some((key) => !key)) throw new Error("The build's metafile is missing a boot chunk.");
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    for (const dep of outputs[key]?.imports ?? []) {
      if (dep.kind !== "import-statement") continue;
      // Import paths in Bun's metafile are output keys (relative to outdir), like the keys themselves.
      if (dep.path in outputs) visit(dep.path);
    }
  };
  for (const key of roots) visit(key!);
  return [...seen].map((key) => rel(fileOf(key)));
}

const originOf = (value: unknown) => {
  try {
    return typeof value === "string" && value.trim() ? new URL(value.trim()).origin : null;
  } catch {
    return null;
  }
};
const backend = originOf(env.VITE_STELLA_BACKEND_URL);
const firstVisitLook = (isDark: boolean): StaticHomeLook => {
  const custom = getThemeById("custom");
  if (!custom) throw new Error("The theme catalog has no custom theme.");
  const { colors, forcedMode, flat } = resolveThemeColors(custom, isDark, custom.base);
  const dark = forcedMode ? forcedMode === "dark" : isDark;
  return { ...staticHomeLook(buildTokens({ themeId: custom.id, colors, dark, flat })), dark: isDark };
};

function staticHomeMarkup(): string {
  const icon = (data: { body: string; name: string; view: number }) => withStroke(data, 1.75).body;
  return fs.readFileSync(path.join(WEB, "static-home", "shell.html"), "utf8")
    .replace("__STELLA_ICON_INBOX__", () => INBOX_TRAY_SVG)
    .replace("__STELLA_ICON_PLUS__", () => icon(Icons.stella.Plus))
    .replace("__STELLA_ICON_SEND__", () => icon(Icons.stella.ArrowUp))
    .replace("__STELLA_LOOK_KEY__", () => STATIC_HOME_LOOK_KEY)
    .replace("__STELLA_FIRST_VISIT__", () => JSON.stringify({ dark: firstVisitLook(true), light: firstVisitLook(false) }));
}
const staticHome = !process.argv.includes("--no-static-home");
const publicDir = path.join(RUNE, "public");
let html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
const entryTag = /<script\s+type="module"\s+src="([^"]+)"><\/script>/.exec(html);
if (!entryTag) throw new Error("index.html has no module script entry.");
const entryScript = `<script type="module" crossorigin src="./${rel(entry.path)}"></script>`;
const preloads = (staticHome ? bootChunks() : bootChunks().slice(1)).map((file) => `<link rel="modulepreload" crossorigin href="./${file}">`);
/** Runs the app once the static home has painted: a cached bundle would otherwise run before the first frame. */
const entryAfterPaint = `<script>(()=>{let started=false;const start=()=>{if(started)return;started=true;const s=document.createElement("script");s.type="module";s.crossOrigin="anonymous";s.src=${JSON.stringify(`./${rel(entry.path)}`)};document.head.appendChild(s)};requestAnimationFrame(()=>setTimeout(start,0));setTimeout(start,100)})()</script>`;
if (staticHome) {
  const markup = staticHomeMarkup();
  html = html
    .replace(LAUNCH_DEAD_CSS, "")
    .replace(MINI_BOOT_MARKUP, "")
    .replace(/(\s*)<div id="root">/, (match, indent: string) => `${indent}${markup.trim().split("\n").join(indent)}${match}`);
}
// The theme bootstrap blocks the parser, so as a file it costs a round trip before the page's
// stylesheet, fonts and modules are requested.
const BOOT_SCRIPT = /<script src="\/(stella-boot\.js)"><\/script>/;
html = html
  .replace(LAUNCH_RESCUE, "")
  .replace(BOOT_SCRIPT, (_m, file: string) => `<script>${fs.readFileSync(path.join(publicDir, file), "utf8").trim()}</script>`)
  .replace(entryTag[0], () => (staticHome ? "" : entryScript))
  .replace(/(url\(\s*"|href=")\/(ui\/[^"]+)"/g, (_m, head: string, ref: string) => `${head}./${emitFile(path.join(RUNE, ref))}"`)
  .replace(/(<(?:link|script|img)\b[^>]*?\s(?:href|src)=")\/([^"]*)"/g, (match, head: string, ref: string) => (fs.existsSync(path.join(publicDir, ref)) ? `${head}./${ref}"` : match))
  .replace("</head>", [
    ...(backend ? [`  <link rel="preconnect" href="${backend}" crossorigin="anonymous">`] : []),
    `  <link rel="stylesheet" href="./${fontCssFile}">`,
    ...preloads.map((tag) => `  ${tag}`),
    "</head>",
  ].join("\n  "))
  .replace("</body>", () => (staticHome ? `  ${entryAfterPaint}\n  </body>` : "</body>"));
scriptSources.push(...[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1]!).digest("base64")}'`));
if (scriptSources.length) html = html.replace(/(<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*?script-src )/, (m) => `${m}${scriptSources.join(" ")} `);
fs.writeFileSync(path.join(outDir, "index.html"), html);
fs.writeFileSync(path.join(outDir, CANVAS_HOST_FILE), CANVAS_HOST_HTML);
fs.cpSync(publicDir, outDir, { recursive: true });

const files = (fs.readdirSync(outDir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(outDir, f)).isFile());
const bytes = files.reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0);
// stella.sh serves this from Cloudflare Workers static assets, which refuse any file over 25 MiB.
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const oversized = files.filter((f) => fs.statSync(path.join(outDir, f)).size > MAX_ASSET_BYTES);
if (oversized.length) throw new Error(`Over the 25 MiB static-asset limit: ${oversized.join(", ")}`);
for (const log of app.logs) if (log.level === "error") console.error(String(log));
console.log(`[rune-web] ${app.outputs.length} outputs, ${files.length} files, ${(bytes / 1048576).toFixed(2)} MB in ${Date.now() - startedAt}ms → ${outDir}`);
