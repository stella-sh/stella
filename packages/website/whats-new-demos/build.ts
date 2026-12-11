/// <reference types="bun-types" />
// Builds the What's New demos into public/whats-new/demos/ (served at stella.sh/whats-new/demos/):
// one small page per scene in scenes/, which the What's New page on stella.sh and the desktop app's
// What's New window both load when a release shows it. A release names its demos in
// packages/contracts/stella-releases.ts (`demos`).
//
// A demo page paints its first frame already built: two same-origin classic scripts in <head>
// (render-blocking, so nothing paints before they ran, however slowly the page itself arrives)
// register Manrope from bytes they carry and build the scene in the same task. The pages' strict
// CSP (public/_headers: script-src 'self', font-src 'self') stays as it is.
//
// Each scene also has first-frame posters (posters/, made by `bun whats-new-demos/posters.ts`) that
// stella.sh shows under the frame while the page comes across the network. They are checked against
// the scene's sources here: a stale or missing poster fails the build (`--dev` only warns), so a
// release never ships a first frame that doesn't match its demo.
//
//   bun whats-new-demos/build.ts [--out <dir>] [--no-minify] [--dev]

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";

const HERE = import.meta.dir;
const REPO = path.resolve(HERE, "../../..");
const CATALOG = path.resolve(HERE, "../../desktop-rune/ui/kit/icons/catalog.gen.ts");
export const POSTERS_DIR = path.join(HERE, "posters");
export const POSTER_MANIFEST = path.join(POSTERS_DIR, "manifest.json");

export type PosterManifest = {
  /** What `bun whats-new-demos/posters.ts` last captured, per scene. */
  scenes: Record<
    string,
    {
      source: string;
      camera: { x: number; y: number; w: number; h: number };
      narrowBelow: number;
      /** Each site poster at a few dozen pixels, as a data URI the page inlines under the real one. */
      tiny: Partial<Record<(typeof SITE_POSTERS)[number], string>>;
    }
  >;
};

/** The site's posters for one scene: dark (the site's look), wide 16:10 and phone 1:1, playing and held. */
export const SITE_POSTERS = ["wide-full", "wide-reduce", "phone-full", "phone-reduce"] as const;
export const sitePosterFile = (id: string, variant: (typeof SITE_POSTERS)[number]) => `${id}-${variant}.webp`;

/** The page every demo is served as. `boot` registers the typeface and theme; `scene` builds the demo. */
export const page = (boot: string, scene: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Stella</title>
<style>
html,body{margin:0;height:100%;overflow:hidden}
html{background:#1c1c1e}
body{background:var(--bg)}
html{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;-webkit-user-select:none;user-select:none;cursor:default;font-family:Manrope,system-ui,sans-serif;text-rendering:geometricPrecision}
</style>
<script src="./${boot}"></script>
<script src="./${scene}"></script>
</head>
<body></body>
</html>
`;

/**
 * Runs first, before the scene: paints the page in the demo's theme and registers Manrope from bytes
 * it carries. A FontFace made from an ArrayBuffer is loaded synchronously (no fetch, so font-src
 * doesn't apply), which lets the scene measure and lay out its text in the same task.
 */
const bootScript = (font: Buffer) => `(function(){
var d=document.documentElement,light=new URLSearchParams(location.search).get("theme")==="light";
d.style.background=light?"#ffffff":"#1c1c1e";d.style.colorScheme=light?"light":"dark";
try{
var s="${font.toString("base64")}",b;
if(Uint8Array.fromBase64)b=Uint8Array.fromBase64(s);else{var r=atob(s),n=r.length;b=new Uint8Array(n);for(var i=0;i<n;i++)b[i]=r.charCodeAt(i);}
var f=new FontFace("Manrope",b.buffer,{weight:"200 800"});document.fonts.add(f);if(f.status==="unloaded")f.load();
}catch(e){}
})();
`;

const hash = (...parts: (string | Buffer)[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex").slice(0, 16);
};

export type BuiltDemos = {
  out: string;
  scenes: string[];
  /** Per scene: a hash of everything its first frame is made of (sources, typeface, page). */
  source: Record<string, string>;
};

export async function buildDemos(opts: { out: string; minify?: boolean }): Promise<BuiltDemos> {
  const { out, minify = true } = opts;
  // What the icon-subset plugin handed the bundler for the catalogue: the subset is what counts.
  let catalogSubset = "";

  // Keep only the icons kit/icons.ts names, not the app's whole catalogue.
  const iconSubset: BunPlugin = {
    name: "icon-subset",
    setup(build) {
      build.onLoad({ filter: /catalog\.gen\.ts$/ }, async (args) => {
        if (path.resolve(args.path) !== CATALOG) return undefined;
        const catalog = (await import(CATALOG)) as Record<string, Record<string, unknown>>;
        const wanted = new Map<string, Set<string>>();
        const source = fs.readFileSync(path.join(HERE, "kit", "icons.ts"), "utf8");
        for (const m of source.matchAll(/cat\.(\w+)(?:\.(\w+)|\["([^"]+)"\])/g)) {
          const group = m[1]!;
          const key = m[2] ?? m[3]!;
          if (!wanted.has(group)) wanted.set(group, new Set());
          wanted.get(group)!.add(key);
        }
        const lines = [...wanted].map(([group, keys]) => {
          const entries = [...keys].map((k) => {
            const value = catalog[group]?.[k];
            if (!value) throw new Error(`whats-new-demos: icon ${group}.${k} isn't in the app's catalogue`);
            return `${JSON.stringify(k)}: ${JSON.stringify(value)}`;
          });
          return `export const ${group} = { ${entries.join(", ")} };`;
        });
        catalogSubset = lines.join("\n");
        return { contents: catalogSubset, loader: "js" };
      });
    },
  };

  // `demo-asset:<file>` (assets/<file>) becomes a data URL inside the scene's script, so a picture
  // is there for the first frame instead of arriving after the page has drawn.
  const inlineAssets: BunPlugin = {
    name: "inline-assets",
    setup(build) {
      build.onResolve({ filter: /^demo-asset:/ }, (args) => ({ path: path.join(HERE, "assets", args.path.slice("demo-asset:".length)) }));
      build.onLoad({ filter: /\/assets\/[^/]+\.webp$/ }, (args) => ({
        contents: `export default ${JSON.stringify(`data:image/webp;base64,${fs.readFileSync(args.path).toString("base64")}`)};`,
        loader: "js",
      }));
    },
  };

  const scenes = fs
    .readdirSync(path.join(HERE, "scenes"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.replace(/\.ts$/, ""))
    .sort();

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const font = fs.readFileSync(path.join(HERE, "assets", "manrope.woff2"));
  const boot = bootScript(font);
  const bootName = `boot-${hash(boot).slice(0, 8)}.js`;
  fs.writeFileSync(path.join(out, bootName), boot);

  const source: Record<string, string> = {};
  const sizes: string[] = [];
  // One classic script per scene (a classic script can't share ES chunks), each built on its own
  // so its inputs are exactly what its first frame depends on.
  for (const id of scenes) {
    const result = await Bun.build({
      entrypoints: [path.join(HERE, "scenes", `${id}.ts`)],
      outdir: out,
      target: "browser",
      format: "iife",
      minify,
      sourcemap: "none",
      metafile: true,
      naming: { entry: "[name]-[hash].js" },
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      plugins: [iconSubset, inlineAssets],
      throw: false,
    });
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      throw new Error(`whats-new-demos: ${id} didn't build`);
    }
    const entry = result.outputs.find((o) => o.kind === "entry-point");
    if (!entry) throw new Error(`whats-new-demos: no output for ${id}`);
    const inputs = Object.keys(result.metafile?.inputs ?? {})
      .map((p) => path.resolve(p))
      .sort()
      .map((abs) => {
        const rel = path.relative(REPO, abs).split(path.sep).join("/");
        const body = abs === CATALOG ? catalogSubset : abs.endsWith(".webp") ? hash(fs.readFileSync(abs)) : fs.readFileSync(abs, "utf8");
        return `${rel}\n${body.replace(/\r\n/g, "\n")}`;
      });
    if (inputs.length === 0) throw new Error("whats-new-demos: the bundler reported no inputs");
    source[id] = hash(page("boot", "scene"), boot, ...inputs);
    fs.writeFileSync(path.join(out, `${id}.html`), page(bootName, path.basename(entry.path)));
    sizes.push(`${id} ${(entry.size / 1024).toFixed(1)} KB`);
  }
  console.log(`whats-new demos → ${path.relative(process.cwd(), out) || out}: ${sizes.join(", ")}; boot ${(Buffer.byteLength(boot) / 1024).toFixed(1)} KB`);
  return { out, scenes, source };
}

/** Copies each scene's site posters next to the pages, after checking they were made from these sources. */
function copyPosters(built: BuiltDemos, dev: boolean) {
  const manifest: PosterManifest = fs.existsSync(POSTER_MANIFEST) ? JSON.parse(fs.readFileSync(POSTER_MANIFEST, "utf8")) : { scenes: {} };
  const stale: string[] = [];
  fs.mkdirSync(path.join(built.out, "posters"), { recursive: true });
  for (const id of built.scenes) {
    const files = SITE_POSTERS.map((v) => sitePosterFile(id, v));
    const fresh = manifest.scenes[id]?.source === built.source[id];
    const present = files.every((f) => fs.existsSync(path.join(POSTERS_DIR, f)));
    if (!fresh || !present) stale.push(id);
    // A stale poster is still better than none while developing; a release build never gets here with one.
    for (const f of files) if (fs.existsSync(path.join(POSTERS_DIR, f))) fs.copyFileSync(path.join(POSTERS_DIR, f), path.join(built.out, "posters", f));
  }
  if (stale.length === 0) return;
  const msg = `whats-new demos: first-frame posters are out of date for ${stale.join(", ")}. Run \`bun whats-new-demos/posters.ts\` in packages/website and commit what it writes.`;
  if (!dev) throw new Error(msg);
  console.warn(`warning: ${msg}`);
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const out = path.resolve(arg("--out") ?? path.join(HERE, "..", "public", "whats-new", "demos"));
  const minify = !process.argv.includes("--no-minify");
  const dev = process.argv.includes("--dev");
  try {
    copyPosters(await buildDemos({ out, minify }), dev);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
