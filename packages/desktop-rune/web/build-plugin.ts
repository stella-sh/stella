// What every web bundle of the Rune UI shares: the resolver plugin that puts the UI on the DOM host
// (web/dom), with the web's replacements (web/replace) and shims, the Stella Views worker bundle, and Stella's
// fonts as files. web/build.ts builds the chat app with it; web/share/build.ts the shared-view page.

import type { BunPlugin } from "bun";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveSpecifier, viteCompatPlugin } from "../host/vite-compat";

/** A page module's own URL is its chunk's, beside the View worker and assets it loads. */
export const viteCompat = viteCompatPlugin({ appPaths: false });

export const RUNE = path.resolve(import.meta.dir, "..");
export const REPO = path.resolve(RUNE, "../..");
export const WEB = path.join(RUNE, "web");
const REPLACE = path.join(WEB, "replace");
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm|mov|wasm|pdf|txt|md|html)$/i;

const resolveFrom = (spec: string, dir: string) => Bun.resolveSync(spec, dir);
const SHIMS: Record<string, string> = {
  fs: "node-fs.ts", "fs/promises": "node-fs.ts", child_process: "node-misc.ts", os: "node-misc.ts", url: "node-misc.ts", path: "node-path.ts",
};

function replacementOf(file: string): string | undefined {
  if (!file.startsWith(RUNE + path.sep) || file.startsWith(WEB + path.sep)) return undefined;
  const candidate = path.join(REPLACE, path.relative(RUNE, file));
  return fs.existsSync(candidate) ? candidate : undefined;
}

/**
 * Desktop-only UI modules whose capabilities are disabled on the website build (`platformCapabilities`
 * has `dictation: false`, `realtimeVoice: false`, `nativeBridges: false`, and `window.desktop` is
 * absent). Stubbing them keeps desktop-only audio/dictation/browser-view/local-sync bytes out of
 * the chat-app boot bundle without modifying shared desktop source.
 */
const WEB_STUBS: Record<string, string> = {
  "ui/shell/sidebar-sections/BrowserSection.tsx": "export function BrowserSection() { return null; }\n",
  "ui/views/ViewShots.tsx": "export function ViewShots() { return null; }\n",
  "ui/shell/companion/use-companion-bridge.ts": "export function useCompanionBridge() {}\nexport function CompanionBridge() { return null; }\n",
  "ui/global/local-mode/SignedOutLocalSync.tsx": "export function SignedOutLocalSync() { return null; }\n",
  "ui/features/voice/runtime/VoiceErrorToastListener.tsx": "export function VoiceErrorToastListener() { return null; }\n",
  "ui/features/voice/runtime/VoiceRuntimeRoot.tsx": "export function VoiceRuntimeRoot() { return null; }\n",
  "ui/shell/root-chrome/use-dictation-toggle-bridge.ts": "export function useDictationToggleBridge() {}\n",
  "ui/features/dictation/hooks/use-dictation-paste.ts": "export const useDictationPaste = () => {};\n",
  "ui/chat/DictationKeyDialog.tsx": `export const DICTATION_KEY_NEEDED_EVENT = "stella:dictation-key-needed";\nexport const DICTATION_KEY_SAVED_EVENT = "stella:dictation-key-saved";\nexport const requestDictationKey = () => false;\nexport function DictationKeyDialog() { return null; }\n`,
  "ui/chat/DictationRecordingBar.tsx": "export function DictationRecordingBar() { return null; }\nexport function DictationCancelButton() { return null; }\n",
  "ui/features/dictation/hooks/use-dictation.ts": `const noop = () => {};\nconst zero = () => 0;\nconst IDLE = Object.freeze({ arm: noop, isRecording: false, isRecordingVisible: false, isTranscribing: false, isSendPending: false, showControls: false, state: "idle", toggle: noop, prewarm: noop, cancel: noop, commitAndSend: noop, readLevel: zero, elapsedMs: 0, error: null, partial: "" });\nexport const DICTATION_TOGGLE_EVENT = "stella:dictation-toggle";\nexport const DEFAULT_DICTATION_SCOPE = "window";\nexport const useDictation = () => IDLE;\nexport const useDictationInput = (_draft, _value, onEdit) => onEdit;\n`,
};

function stubKeyOf(file: string): string | undefined {
  if (!file.startsWith(RUNE + path.sep) || file.startsWith(WEB + path.sep)) return undefined;
  const rel = path.relative(RUNE, file).split(path.sep).join("/");
  return rel in WEB_STUBS ? rel : undefined;
}

export const webPlugin: BunPlugin = {
  name: "stella-rune-web",
  setup(build) {
    // A Rune module with a web twin (web/replace/<its path in the package>) or desktop-only stub resolves to it.
    build.onResolve({ filter: /^(@\/|\.\.?\/)[^?]*$/ }, (a) => {
      if (!a.importer.startsWith(RUNE + path.sep)) return undefined;
      const file = resolveSpecifier(a.path, a.importer);
      const replacement = file && replacementOf(file);
      if (replacement) return { path: replacement };
      const stub = file && stubKeyOf(file);
      if (stub) return { path: stub, namespace: "stella-web-stub" };
      return undefined;
    });
    build.onLoad({ filter: /.*/, namespace: "stella-web-stub" }, (a) => ({
      contents: WEB_STUBS[a.path] ?? "",
      loader: "js",
    }));
    const runeSource = (importer: string) => importer.startsWith(path.join(RUNE, "ui") + path.sep) || importer.startsWith(REPLACE + path.sep);
    build.onResolve({ filter: /^(rune-jsx|react)\/jsx-(dev-)?runtime$/ }, (a) =>
      a.path.startsWith("rune-jsx") || runeSource(a.importer) ? { path: path.join(WEB, "jsx-runtime.ts") } : undefined,
    );
    build.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, (a) => {
      return { path: a.path === "react" && runeSource(a.importer) ? path.join(WEB, "react-proxy.js") : resolveFrom(a.path, RUNE) };
    });
    build.onResolve({ filter: /^(node:)?(fs|fs\/promises|child_process|os|url|path)$/ }, (a) => {
      if (a.importer.includes(`${path.sep}node_modules${path.sep}`) && !a.path.startsWith("node:")) return undefined;
      return { path: path.join(WEB, "shims", SHIMS[a.path.replace(/^node:/, "")]!) };
    });
    build.onLoad({ filter: ASSET }, async (a) => {
      if (a.path.includes(`${path.sep}node_modules${path.sep}`) && !/\.(png|jpe?g|gif|webp|svg)$/i.test(a.path)) return undefined;
      return { contents: await Bun.file(a.path).bytes(), loader: "file" };
    });
  },
};

/** A Stella View's worker (web/views/view-worker.ts), its own bundle in `dir`; returns its file name. */
export async function buildViewWorker(dir: string, minify: boolean): Promise<string> {
  const viewWorker = await Bun.build({
    entrypoints: [path.join(WEB, "views", "view-worker.ts")],
    outdir: dir,
    target: "browser",
    format: "esm",
    minify,
    sourcemap: "none",
    naming: "[name]-[hash].[ext]",
    throw: false,
  });
  const viewWorkerFile = viewWorker.outputs.find((o) => o.kind === "entry-point");
  if (!viewWorker.success || !viewWorkerFile) {
    for (const log of viewWorker.logs) console.error(String(log));
    throw new Error("The views worker build failed.");
  }
  return path.basename(viewWorkerFile.path);
}

/**
 * Stella's fonts: the stylesheet and its font files in `outDir/<assets>`, each font a file (Bun
 * inlines small ones as data URLs; a page preloads them as files). Returns the stylesheet's path
 * relative to `outDir` and `emitFile`, which copies another file beside them under a hashed name.
 */
export async function buildFonts(outDir: string, assets: string): Promise<{ css: string; emitFile: (file: string) => string }> {
  const fonts = await Bun.build({
    entrypoints: [path.join(RUNE, "ui", "shared", "styles", "fonts.css")],
    outdir: outDir,
    target: "browser",
    minify: true,
    publicPath: "./",
    naming: { entry: `${assets}/[name]-[hash].[ext]`, asset: `${assets}/[name]-[hash].[ext]` },
    throw: false,
  });
  if (!fonts.success) {
    for (const log of fonts.logs) console.error(String(log));
    throw new Error("The font stylesheet build failed.");
  }
  const rel = (file: string) => path.relative(outDir, file).split(path.sep).join("/");
  const fontCss = fonts.outputs.find((o) => o.path.endsWith(".css"));
  if (!fontCss) throw new Error("The font build produced no stylesheet.");
  const fontOutputs = fonts.outputs.filter((o) => o.kind === "asset");
  const emitFile = (file: string) => {
    const ext = path.extname(file);
    const built = fontOutputs.find((o) => path.basename(o.path).startsWith(`${path.basename(file, ext)}-`) && o.path.endsWith(ext));
    if (built) return rel(built.path);
    const bytes = fs.readFileSync(file);
    const hash = createHash("sha256").update(bytes).digest("base64url").slice(0, 8);
    const name = `${assets}/${path.basename(file, ext)}-${hash}${ext}`;
    fs.writeFileSync(path.join(outDir, name), bytes);
    return name;
  };
  const fontSource = path.join(RUNE, "ui", "shared", "styles", "fonts.css");
  const fontFiles = [...fs.readFileSync(fontSource, "utf8").matchAll(/url\(\s*"?([^")]+)"?\s*\)/g)].map((m) => path.resolve(path.dirname(fontSource), m[1]!));
  const fileForDataUrl = (url: string) => {
    const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
    const file = fontFiles.find((f) => fs.existsSync(f) && fs.statSync(f).size === bytes.length && fs.readFileSync(f).equals(bytes));
    return file ? `./${path.basename(emitFile(file))}` : url;
  };
  const fontCssText = fs
    .readFileSync(fontCss.path, "utf8")
    .replace(/url\(\s*("?)(data:font\/[^")]+)\1\s*\)/g, (_m, _q, url: string) => `url(${fileForDataUrl(url)})`)
    .replace(new RegExp(`url\\("?\\./${assets}/`, "g"), (m) => m.replace(`./${assets}/`, "./"));
  fs.rmSync(fontCss.path);
  const css = `${assets}/fonts-${createHash("sha256").update(fontCssText).digest("base64url").slice(0, 8)}.css`;
  fs.writeFileSync(path.join(outDir, css), fontCssText);
  return { css, emitFile };
}
