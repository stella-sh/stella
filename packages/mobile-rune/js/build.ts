// The phone's JS bundle: one classic script (app.js) the iOS app evaluates in JavaScriptCore.
// It holds the desktop host's bridge and React reconciler (packages/desktop-rune/host), the
// DOM stand-ins the UI's logic needs (host/dom), the web polyfills (js/polyfills.ts) and
// the app: the phone shell (packages/mobile-rune/ui) over the Rune UI kit, chat and theme
// (packages/desktop-rune/ui) with its stores, in its web build (cloud execution).
//   bun packages/mobile-rune/js/build.ts [--out DIR] [--no-minify] [--backend dev|prod|URL]

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../contracts/locales";
import type { BunPlugin } from "bun";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { webBuildEnv } from "../../desktop-rune/web/build-env";
import { resolveSpecifier, UI_SRC, viteCompatPlugin } from "../../desktop-rune/host/vite-compat";
import { bundleDigest, bundleFiles, type BundleInfo, nativeAbi, PLATFORMS } from "../scripts/native-abi";

const MOBILE = path.resolve(import.meta.dir, "..");
const REPO = path.resolve(MOBILE, "../..");
const RUNE = path.join(REPO, "packages", "desktop-rune");
const JS = path.join(MOBILE, "js");
const REPLACE = path.join(JS, "replace");
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm|mov|wasm|pdf|txt|md|html)$/i;

const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const outDir = path.resolve(flag("--out") ?? path.join(MOBILE, "build", "js"));
const minify = !process.argv.includes("--no-minify");
const keepNames = process.env.STELLA_JS_KEEP_NAMES === "1";

// `--backend dev|prod|<url>`: the backend the app talks to (its Apps hosts are paired with it).
const BACKENDS: Record<string, string> = {
  dev: "https://stella-v2-cloud-builder-dev.fromyou.workers.dev",
  prod: "https://stella-v2-cloud-builder-prod.fromyou.workers.dev",
};
const backend = flag("--backend");
if (backend) process.env.VITE_STELLA_BACKEND_URL = BACKENDS[backend] ?? backend;
const env = webBuildEnv(RUNE);
for (const [k, v] of Object.entries(env)) if (k.startsWith("VITE_") && typeof v === "string") process.env[k] = v;
process.env.VITE_STELLA_WEB_BUILD = "1";
process.env.VITE_STELLA_MOBILE_RUNE = "1";
process.env.STELLA_UI_BASE_URL = "./";
// `import.meta.env` is read at run time, so a self-hosted server's address reaches every module (js/launch-server.ts).
process.env.STELLA_RUNE_ENV_GLOBAL = "__stellaViteEnv";

// The Expo project the backend sends push through (the one the React Native app registered), for the phone's Expo push token.
const EAS_PROJECT_ID = "892d4162-8a4f-40e8-a0d5-b24516cb7537";
const easProjectId = process.env.STELLA_MOBILE_EAS_PROJECT_ID ?? EAS_PROJECT_ID;

const resolveFrom = (spec: string, dir: string) => Bun.resolveSync(spec, dir);
const WEB_SHIMS = path.join(RUNE, "web", "shims");
const SHIMS: Record<string, string> = {
  fs: path.join(JS, "shims", "node-fs.ts"),
  "fs/promises": path.join(JS, "shims", "node-fs.ts"),
  crypto: path.join(JS, "shims", "node-crypto.ts"),
  child_process: path.join(WEB_SHIMS, "node-misc.ts"),
  os: path.join(JS, "shims", "node-os.ts"),
  url: path.join(WEB_SHIMS, "node-misc.ts"),
  path: path.join(WEB_SHIMS, "node-path.ts"),
  events: path.join(JS, "shims", "node-events.ts"),
  buffer: path.join(JS, "shims", "node-buffer.ts"),
  util: path.join(JS, "shims", "node-util.ts"),
};

/** `js/replace/<path>` stands in for `packages/desktop-rune/<path>` on the phone. */
function replacementOf(file: string): string | undefined {
  if (!file.startsWith(RUNE + path.sep)) return undefined;
  const rel = path.relative(RUNE, file).replace(/\.(m?[jt]sx?)$/, "");
  for (const ext of [".ts", ".tsx", ".js"]) {
    const candidate = path.join(REPLACE, rel + ext);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveRelative(spec: string, importer: string): string | undefined {
  const base = path.resolve(path.dirname(importer), spec);
  for (const ext of ["", ".ts", ".tsx", ".js", ".jsx"]) if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) return base + ext;
  for (const ext of [".ts", ".tsx", ".js"]) if (fs.existsSync(path.join(base, "index" + ext))) return path.join(base, "index" + ext);
  return undefined;
}

/** The UI's sources (desktop-rune/ui), which the `@/` alias names. */
const UI = UI_SRC;

// Bun's bundler drops namespace bindings (`import * as ns`, `export * as ns`, e.g. zod's `util`,
// the kit's `Icons`) whenever any plugin has an onResolve hook on relative paths, even one that
// returns nothing. Modules with a relative namespace import get every relative specifier made
// absolute before those hooks see it (with the phone's replacements applied).
const NAMESPACE_FROM_RELATIVE = /(?:import|export)\s*\*\s*as\s+[\w$]+\s+from\s*["']\.\.?\//;
const namespaceFix: BunPlugin = {
  name: "stella-rune-namespace-fix",
  setup(build) {
    build.onLoad({ filter: /\.(m?js|jsx|tsx?)$/ }, async (a) => {
      const text = await Bun.file(a.path).text();
      if (!NAMESPACE_FROM_RELATIVE.test(text)) return undefined;
      const local = !a.path.includes(`${path.sep}node_modules${path.sep}`);
      if (local && (text.includes("import.meta.glob") || text.includes("import.meta.env"))) throw new Error(`namespace fix: ${a.path} also needs vite-compat`);
      const contents = text.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.?\/[^"']+)\2/g, (_m, pre: string, q: string, spec: string) => {
        let target = path.resolve(path.dirname(a.path), spec);
        if (local) {
          const file = resolveRelative(spec, a.path);
          if (file) target = replacementOf(file) ?? file;
        }
        return `${pre}${q}${target}${q}`;
      });
      const ext = a.path.match(/\.(m?js|jsx|tsx?)$/)![1];
      return { contents, loader: (ext === "mjs" ? "js" : ext) as "js" | "jsx" | "ts" | "tsx" };
    });
  },
};
// The chat layer's private-chat path (chat storage "local") reaches the desktop's chats through
// `window.desktop`. On the phone those files read `globalThis.__stellaComputerChats` instead:
// a computer's chats over the paired device link while the phone uses that computer
// (ui/computer/computer-mode.ts), otherwise nothing. The rest of the app never sees a desktop
// API, so it stays the phone's. The cloud chat bridge stands aside for that path meanwhile, as it
// does on a computer, so the composer sends through it.
const toComputerChats = (text: string) => text.replace(/\bwindow\.desktop\b/g, "globalThis.__stellaComputerChats");
const COMPUTER_CHAT_FILES = new Map<string, (text: string) => string>([
  ...[
    "context/chat-store.tsx",
    "features/chat/pi/pi-chat-store.ts",
    "features/chat/services/chat-storage-preference.ts",
    "features/chat/services/lineage-messages-store.ts",
    "features/chat/services/local-activity-store.ts",
    "features/chat/services/local-chat-store.ts",
    "features/chat/services/local-files-store.ts",
    "features/chat/services/local-message-timeline-store.ts",
    "features/chat/services/thread-activity-store.ts",
    "features/chat/streaming/use-local-agent-stream.ts",
  ].map((file) => [path.join(UI, file), toComputerChats] as const),
  [
    // A send names the device it came from; the computer sets its own, so the phone's link id does.
    path.join(UI, "platform/desktop/device-id.ts"),
    (text) => {
      const start = "export const getOrCreateDeviceId = async () => {";
      if (!text.includes(start)) throw new Error("computer chats: device-id.ts no longer starts getOrCreateDeviceId as before");
      return text.replace(
        start,
        `${start}\n  const computer = (globalThis as { __stellaComputerChats?: { system: { getDeviceId(): Promise<string> } } }).__stellaComputerChats;\n  if (computer) return computer.system.getDeviceId();`,
      );
    },
  ],
  [
    // Not a computer's chats either: the cards a reply's Drive pictures, videos and pages get,
    // which the phone makes itself (js/chat-evidence.ts) as Electron does on a computer.
    path.join(UI, "features/chat/hooks/use-drive-evidence-cards.ts"),
    (text) => {
      const read = "window.desktop?.chatEvidence";
      if (text.split(read).length !== 3) throw new Error("drive evidence: use-drive-evidence-cards.ts no longer reads window.desktop?.chatEvidence twice as before");
      return text.replaceAll(read, "(globalThis as { __stellaChatEvidence?: { driveCards?: (files: unknown[], options?: { generation?: number }) => Promise<EvidenceCard[]> } }).__stellaChatEvidence");
    },
  ],
  [
    // Not a computer's chats: the chat store's cache of the last session, which the phone keeps
    // itself (js/conversation-cache.ts) rather than through a desktop API.
    path.join(UI, "features/cloud/cloud-conversation-cache-client.ts"),
    (text) => {
      const read = "return window.desktop?.cloudConversationCache ?? null;";
      if (!text.includes(read)) throw new Error("conversation cache: cloud-conversation-cache-client.ts no longer reads window.desktop as before");
      return text.replace(read, "return (globalThis as { __stellaConversationCache?: CloudConversationCacheRendererApi }).__stellaConversationCache ?? null;");
    },
  ],
  [
    // Not a computer's chats: a finished media job's file, which Electron saves on a computer and
    // the phone saves into its own Documents (js/media-outputs.ts). Without it a card whose
    // picture was made in the cloud stayed on "Generating image…".
    path.join(UI, "app/media/media-output.ts"),
    (text) => {
      const read = "const saveApi = window.desktop?.media?.saveOutput;";
      if (text.split(read).length !== 2) throw new Error("media outputs: media-output.ts no longer reads window.desktop?.media?.saveOutput once as before");
      return text.replace(
        read,
        "const saveApi = (globalThis as { __stellaMediaOutputs?: { saveOutput: (url: string, fileName: string) => Promise<{ ok: boolean; path?: string; error?: string }> } }).__stellaMediaOutputs?.saveOutput;",
      );
    },
  ],
  [
    // The other half: a card reads the file it saved there, where any other path is read from the Drive.
    path.join(UI, "shared/hooks/use-display-file-data.ts"),
    (text) => {
      const read = "    const copy = await readDeviceFileCopy(filePath, maxBytes);";
      if (text.split(read).length !== 2) throw new Error("media outputs: use-display-file-data.ts no longer reads readDeviceFileCopy once as before");
      return text.replace(
        read,
        `    const saved = (globalThis as { __stellaMediaOutputs?: { read: (path: string, maxBytes?: number) => DisplayFileRead | null } }).__stellaMediaOutputs?.read(filePath, maxBytes);\n    if (saved) return saved;\n${read}`,
      );
    },
  ],
  [
    path.join(UI, "features/cloud/use-cloud-chat-bridge.tsx"),
    (text) => {
      const webShell = "const webShell = isWebShell();";
      if (!text.includes(webShell)) throw new Error("computer chats: use-cloud-chat-bridge.tsx no longer reads isWebShell() as before");
      return text.replace(webShell, "const webShell = isWebShell() && !(globalThis as { __stellaComputerChats?: unknown }).__stellaComputerChats;");
    },
  ],
]);
const computerChats: BunPlugin = {
  name: "stella-rune-computer-chats",
  setup(build) {
    build.onLoad({ filter: /\.tsx?$/ }, async (a) => {
      const rewrite = COMPUTER_CHAT_FILES.get(a.path);
      if (!rewrite) return undefined;
      const text = await Bun.file(a.path).text();
      // This hook takes the file whole, so the other plugins' rewrites must not be needed here.
      if (NAMESPACE_FROM_RELATIVE.test(text) || text.includes("import.meta")) throw new Error(`computer chats: ${a.path} needs another plugin's rewrite too`);
      return { contents: rewrite(text), loader: a.path.endsWith("x") ? "tsx" : "ts" };
    });
  },
};
const mobilePlugin: BunPlugin = {
  name: "stella-rune-mobile",
  setup(build) {
    // The UI's `@/` alias (desktop-rune/ui) gets the phone's stand-ins (js/replace/ui/…).
    build.onResolve({ filter: /^@\// }, (a) => {
      const file = resolveSpecifier(a.path, a.importer);
      const replacement = file && replacementOf(file);
      return replacement && replacement !== a.importer ? { path: replacement } : undefined;
    });
    // Rune elements are the engine's own host elements: `rune-jsx` is React's JSX runtime, with text fields as the binary needs them (js/secure-input.ts).
    build.onResolve({ filter: /^rune-jsx\/jsx-(dev-)?runtime$/ }, (a) => ({ path: path.join(JS, a.path.replace(/^rune-jsx\//, "") + ".ts") }));
    // One React for everything (desktop-rune's), and the reconciler next to it.
    // STELLA_JS_PROFILE=1 builds React's profiling reconciler, which times each component (js/trace.ts reports it).
    if (process.env.STELLA_JS_PROFILE === "1") build.onResolve({ filter: /^react-reconciler$/ }, () => ({ path: resolveFrom("react-reconciler/cjs/react-reconciler.profiling.js", RUNE) }));
    // Bun takes a file's JSX from React itself where it doesn't apply desktop-rune's tsconfig, and which files those are changes from build to build: the app's own files get the phone's runtime either way.
    build.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, (a) => (a.importer.includes(`${path.sep}node_modules${path.sep}`) || path.dirname(a.importer) === JS ? undefined : { path: path.join(JS, a.path.replace(/^react\//, "") + ".ts") }));
    build.onResolve({ filter: /^(react|react-dom|react-reconciler)(\/.*)?$/ }, (a) => ({ path: resolveFrom(a.path, RUNE) }));
    // The phone's own files use the desktop's workspace packages (`@stella/views`, `@stella/contracts`), linked under desktop-rune.
    build.onResolve({ filter: /^@stella\// }, (a) => (a.importer.startsWith(MOBILE + path.sep) ? { path: resolveFrom(a.path, RUNE) } : undefined));
    // The saved logins' crypto (ui/saved-values), the one copy @stella/contracts seals secure answers with.
    build.onResolve({ filter: /^@noble\// }, (a) => (a.importer.startsWith(MOBILE + path.sep) ? { path: resolveFrom(a.path, path.join(REPO, "packages", "contracts")) } : undefined));
    build.onResolve({ filter: /^bun:/ }, () => ({ path: path.join(JS, "shims", "bun-ffi.ts") }));
    build.onResolve({ filter: /^(node:)?(fs|fs\/promises|crypto|child_process|os|url|path|events|buffer|util)$/ }, (a) => {
      if (a.importer.includes(`${path.sep}node_modules${path.sep}`) && !a.path.startsWith("node:")) return undefined;
      return { path: SHIMS[a.path.replace(/^node:/, "")]! };
    });
    build.onResolve({ filter: /^node:/ }, () => ({ path: path.join(JS, "shims", "node-empty.ts") }));
    // The phone's own files reach desktop-rune by relative paths too, and get its replacements.
    build.onResolve({ filter: /^\.\.?\// }, (a) => {
      if (!a.importer.startsWith(RUNE + path.sep) && !a.importer.startsWith(MOBILE + path.sep)) return undefined;
      const file = resolveRelative(a.path, a.importer);
      const replacement = file && replacementOf(file);
      return replacement && replacement !== a.importer ? { path: replacement } : undefined;
    });
    // desktop-rune's `import.meta.glob` modules (vite-compat makes them absolute paths) get the phone's replacements as well.
    build.onResolve({ filter: new RegExp(`^${RUNE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\/]`) }, (a) => {
      const replacement = replacementOf(a.path);
      return replacement && replacement !== a.importer ? { path: replacement } : undefined;
    });
    // Assets ship in the app bundle: an import is its path there.
    build.onLoad({ filter: ASSET }, async (a) => {
      if (a.path.includes(`${path.sep}node_modules${path.sep}`) && !/\.(png|jpe?g|gif|webp|svg|ttf|otf)$/i.test(a.path)) return undefined;
      const name = path.basename(a.path);
      if (/\.(ttf|otf)$/i.test(name)) return { contents: `export default __native.env.resources + "/fonts/" + ${JSON.stringify(name)};`, loader: "js" };
      const rel = `assets/${Bun.hash(a.path).toString(16)}-${name}`;
      fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
      fs.copyFileSync(a.path, path.join(outDir, rel));
      // Beside app.js: the baked bundle's folder or an over-the-air one's (js/natives.d.ts `bundle`).
      return { contents: `export default (__native.env.bundle ?? __native.env.resources) + "/" + ${JSON.stringify(rel)};`, loader: "js" };
    });
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
  },
};

const startedAt = Date.now();
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const result = await Bun.build({
  entrypoints: [path.join(JS, "entry.ts")],
  outdir: outDir,
  target: "browser",
  format: "iife",
  splitting: false,
  minify: minify ? { whitespace: true, syntax: true, identifiers: !keepNames } : false,
  sourcemap: "none",
  naming: { entry: "app.[ext]" },
  // STELLA_JS_NODE_ENV=development builds React's development bundle, whose errors and warnings name the component.
  define: { "process.env.NODE_ENV": JSON.stringify(process.env.STELLA_JS_NODE_ENV ?? "production"), "process.env.STELLA_EAS_PROJECT_ID": JSON.stringify(easProjectId), "import.meta.hot": "undefined", "import.meta.dir": "__native.env.resources", "import.meta.dirname": "__native.env.resources", "import.meta.url": JSON.stringify("file:///app/app.js") },
  // A phone has no app folder to load a lazy prose module from (Legal, the AI consent sheet), so they are bundled.
  plugins: [computerChats, namespaceFix, mobilePlugin, viteCompatPlugin({ lazyProse: false })],
  throw: false,
});
if (!result.success) {
  for (const log of result.logs) console.error(log.position ? `${log.position.file}:${log.position.line}: ${log.message}` : String(log));
  throw new Error("The phone bundle failed.");
}
// Check phone-only callers too: a desktop merge can remove a key from every catalog.
const translations = Bun.spawnSync([process.execPath, path.join(REPO, "scripts/check-i18n-parity.mjs"), "--calls-only"], { stderr: "inherit" });
if (!translations.success) throw new Error("Unknown translation keys in the phone UI.");
// The phone's catalog loader reads the selected local JSON from the same signed bundle
// as app.js; keep other languages off JSC/V8's startup path, not off the phone.
const assetDir = path.join(outDir, "assets");
fs.mkdirSync(assetDir, { recursive: true });
for (const locale of SUPPORTED_LOCALES) {
  if (locale !== DEFAULT_LOCALE) fs.copyFileSync(path.join(UI, "shared/i18n/locales", `${locale}.json`), path.join(assetDir, `locale-${locale}.json`));
}
const entry = result.outputs.find((o) => o.kind === "entry-point")!;
// A text field made by React's own runtime skips js/secure-input.ts: on Android up to 1.3.0 it shows a password as plain text.
if (/\.jsx(?:s|DEV)?\("input"/.test(fs.readFileSync(entry.path, "utf8"))) throw new Error("A text field in the phone bundle doesn't go through js/secure-input.ts (its JSX comes from React directly).");
// The phone's Bun is js/bun-shim.ts: shared code reaching for a Bun built-in it lacks (master's
// `Bun.markdown` did) throws mid-render on a real chat, so the bundle may only use what the shim
// has, or reach for the rest optionally (`Bun.X?.…`).
{
  const shim = fs.readFileSync(path.join(MOBILE, "js", "bun-shim.ts"), "utf8");
  const body = shim.slice(shim.indexOf("g.Bun = {"));
  const has = new Set([...body.slice(0, body.indexOf("\n};")).matchAll(/^ {2}(?:async )?([A-Za-z_$][\w$]*)\s*[(:,]/gm)].map((m) => m[1]!));
  if (has.size < 5) throw new Error("bun-shim.ts: couldn't read the shim's members");
  const missing = new Set<string>();
  for (const m of fs.readFileSync(entry.path, "utf8").matchAll(/\bBun\)?\.([A-Za-z_$][\w$]*)(\?\.)?/g)) {
    if (!m[2] && !has.has(m[1]!)) missing.add(m[1]!);
  }
  if (missing.size) throw new Error(`The phone bundle uses Bun.${[...missing].join(", Bun.")}, which js/bun-shim.ts doesn't have: give the phone a stand-in (js/replace) or add it to the shim.`);
}
// JavaScriptCore keeps a script's source for as long as it runs, one byte a character when every
// character is Latin-1 and two when any is not: a few hundred ellipses and curly quotes in strings
// doubled the bundle's 5.6 MB. They are written as \uXXXX escapes instead, which mean the same in
// a string, a template, a regular expression and an identifier. A tagged template's raw text would
// change, so the build stops if one holds such a character.
{
  const text = fs.readFileSync(entry.path, "utf8");
  if (/[^\x00-\x7f]/.test(text)) {
    const source = ts.createSourceFile("app.js", text, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
    const tagged: [number, number][] = [];
    const visit = (n: ts.Node) => {
      if (ts.isTaggedTemplateExpression(n)) tagged.push([n.template.getStart(source), n.template.end]);
      ts.forEachChild(n, visit);
    };
    visit(source);
    let out = "";
    let from = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 128) continue;
      if (tagged.some(([a, b]) => i >= a && i < b)) throw new Error(`app.js: a tagged template holds a non-ASCII character at ${i}: ${JSON.stringify(text.slice(i - 30, i + 30))}`);
      // After an odd run of backslashes the character is itself escaped: that backslash goes.
      let slashes = 0;
      while (text.charCodeAt(i - 1 - slashes) === 92) slashes++;
      out += text.slice(from, i - (slashes % 2)) + "\\u" + c.toString(16).padStart(4, "0");
      from = i + 1;
    }
    fs.writeFileSync(entry.path, out + text.slice(from));
  }
}
// Which bundle this is, for over-the-air updates (scripts/ota.ts): a later build is a newer version.
{
  // What it was built against, which scripts/ota.ts checks before it signs the bundle for phones:
  // this checkout's native ABI per platform, the backend, and the digest of its files as written.
  const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO }).stdout.toString().trim();
  const info: BundleInfo = {
    jsVersion: Math.floor(startedAt / 1000),
    commit,
    backend: backend ?? null,
    abi: Object.fromEntries(PLATFORMS.map((p) => [p, nativeAbi(p)])),
    bundleId: bundleDigest(bundleFiles(outDir)),
  };
  fs.writeFileSync(path.join(outDir, "bundle.json"), JSON.stringify(info) + "\n");
}
console.log(`app.js ${(fs.statSync(entry.path).size / 1024).toFixed(0)} KB in ${Date.now() - startedAt} ms → ${outDir}`);
