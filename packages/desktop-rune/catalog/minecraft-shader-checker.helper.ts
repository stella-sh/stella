// Minecraft Shader Checker's helper: finds Minecraft and the common launchers' instances on this computer,
// reads each one's game and loader version and its Sodium / Iris / OptiFine jars (fabric.mod.json,
// quilt.mod.json, mods.toml inside the jars), checks them against Modrinth's public API, lists the shader
// packs, and fixes what keeps the Shader Packs button away: after a backup of the mods folder it downloads
// the right jars from Modrinth (sha512 checked before a file goes in) and moves conflicting ones into the
// backup. Undo puts everything back. It answers only the App (x-stella-helper-token).
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, fstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const DATA = process.env.STELLA_HELPER_DATA || join(homedir(), ".stella-minecraft-shader-checker");
const HOME = homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const UA = "stella.sh/minecraft-shader-checker (https://stella.sh/apps/minecraft-shader-checker)";
const API = "https://api.modrinth.com/v2";
const HOMES = [...new Set([HOME, (() => { try { return realpathSync(HOME); } catch { return HOME; } })()])];
const shown = (p: string) => { for (const h of HOMES) if (p.startsWith(h + sep)) return `~${p.slice(h.length)}`; return p; };
const APPDATA = process.env.APPDATA || join(HOME, "AppData", "Roaming");
const XDG = process.env.XDG_DATA_HOME || join(HOME, ".local", "share");
const SUPPORT = join(HOME, "Library", "Application Support");
mkdirSync(DATA, { recursive: true });

// ───────── jars are ZIPs: read the central directory, then only the entries asked for ─────────
type ZipEntry = { name: string; method: number; csize: number; size: number; local: number };
function zipEntries(fd: number): ZipEntry[] {
  const size = fstatSync(fd).size;
  const tailLen = Math.min(size, 65557);
  const tail = Buffer.alloc(tailLen);
  readSync(fd, tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip");
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOff = tail.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff && eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
    const z64 = Number(tail.readBigUInt64LE(eocd - 12));
    const rec = Buffer.alloc(56);
    readSync(fd, rec, 0, 56, z64);
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOff = Number(rec.readBigUInt64LE(48));
  }
  if (cdSize > 64 * 1024 * 1024) throw new Error("zip directory too big");
  const cd = Buffer.alloc(cdSize);
  readSync(fd, cd, 0, cdSize, cdOff);
  const out: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50; n++) {
    const method = cd.readUInt16LE(p + 10), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    let local = cd.readUInt32LE(p + 42);
    const name = cd.toString("utf8", p + 46, p + 46 + nl);
    if (local === 0xffffffff || csize === 0xffffffff) {
      // zip64 extra field
      let q = p + 46 + nl;
      const end = q + xl;
      while (q + 4 <= end) {
        const id = cd.readUInt16LE(q), len = cd.readUInt16LE(q + 2);
        if (id === 1) { let r = q + 4; const vals: number[] = []; while (r + 8 <= q + 4 + len) { vals.push(Number(cd.readBigUInt64LE(r))); r += 8; } let k = 0; if (usize === 0xffffffff) k++; const cs = csize === 0xffffffff ? vals[k++] : csize; if (local === 0xffffffff) local = vals[k] ?? local; out.push({ name, method, csize: cs ?? csize, size: usize, local }); break; }
        q += 4 + len;
      }
      if (out[out.length - 1]?.name !== name) out.push({ name, method, csize, size: usize, local });
    } else out.push({ name, method, csize, size: usize, local });
    p += 46 + nl + xl + cl;
  }
  return out;
}
function zipRead(fd: number, e: ZipEntry, max = 32 * 1024 * 1024): Buffer {
  if (e.csize > max) throw new Error("entry too big");
  const h = Buffer.alloc(30);
  readSync(fd, h, 0, 30, e.local);
  const start = e.local + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  const raw = Buffer.alloc(e.csize);
  readSync(fd, raw, 0, e.csize, start);
  if (e.method === 0) return raw;
  if (e.method === 8) return inflateRawSync(raw);
  throw new Error("unsupported compression");
}
function withZip<T>(path: string, fn: (fd: number, entries: ZipEntry[]) => T): T | null {
  let fd = -1;
  try { fd = openSync(path, "r"); return fn(fd, zipEntries(fd)); } catch { return null; } finally { if (fd >= 0) closeSync(fd); }
}

// ───────── versions: Fabric's predicates ("0.8.x", ">=0.12.3", "~1.21", lists) ─────────
type Ver = { nums: number[]; pre: string };
const parseVer = (s: string): Ver => {
  const core = s.trim().replace(/^v/i, "").split("+")[0]!;
  const dash = core.indexOf("-");
  const main = dash >= 0 ? core.slice(0, dash) : core;
  return { nums: main.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN)), pre: dash >= 0 ? core.slice(dash + 1) : "" };
};
function cmpVer(a: string, b: string): number {
  const x = parseVer(a), y = parseVer(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const p = x.nums[i] ?? 0, q = y.nums[i] ?? 0;
    if (Number.isNaN(p) || Number.isNaN(q)) continue;
    if (p !== q) return p < q ? -1 : 1;
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  return x.pre < y.pre ? -1 : x.pre > y.pre ? 1 : 0;
}
function termOk(v: string, term: string): boolean {
  term = term.trim();
  if (!term || term === "*") return true;
  const m = /^(>=|<=|>|<|=|~|\^)?\s*(.+)$/.exec(term)!;
  const op = m[1] ?? "", want = m[2]!;
  if (/[xX*]/.test(want)) {
    const parts = want.split(".");
    const vp = parseVer(v).nums;
    return parts.every((p, i) => /^[xX*]$/.test(p) || Number(p) === vp[i]);
  }
  const c = cmpVer(v, want);
  if (op === ">=") return c >= 0;
  if (op === "<=") return c <= 0;
  if (op === ">") return c > 0;
  if (op === "<") return c < 0;
  if (op === "~") { const w = parseVer(want).nums; const n = parseVer(v).nums; return c >= 0 && n[0] === w[0] && (w.length < 2 || n[1] === w[1]); }
  if (op === "^") { const w = parseVer(want).nums; const n = parseVer(v).nums; return c >= 0 && n[0] === w[0] && (w[0] !== 0 || n[1] === w[1]); }
  return c === 0;
}
const predOk = (v: string, pred: unknown): boolean =>
  Array.isArray(pred) ? pred.some((p) => predOk(v, p)) : typeof pred === "string" ? pred.split(/\s+/).filter(Boolean).every((t) => termOk(v, t)) : true;

// ───────── the jars in a mods folder ─────────
type Jar = { file: string; id: string; name: string; version: string; loader: string; mc?: unknown; deps: Record<string, unknown>; breaks: Record<string, unknown>; disabled: boolean };
const KNOWN = new Set(["sodium", "iris", "optifine", "optifabric", "embeddium", "rubidium", "oculus", "magnesium", "indium"]);
function readJar(path: string): Jar | null {
  const file = basename(path);
  return withZip(path, (fd, entries) => {
    const byName = new Map(entries.map((e) => [e.name, e]));
    const text = (n: string) => { const e = byName.get(n); return e ? zipRead(fd, e).toString("utf8") : null; };
    const base = { file, disabled: /\.disabled$/i.test(file), deps: {}, breaks: {} };
    const fmj = text("fabric.mod.json");
    if (fmj) {
      try {
        const j = JSON.parse(fmj.replace(/^\uFEFF/, "").replace(/[\u0000-\u0019]+/g, " "));
        return { ...base, id: String(j.id), name: String(j.name ?? j.id), version: String(j.version ?? ""), loader: "fabric", mc: j.depends?.minecraft, deps: j.depends ?? {}, breaks: j.breaks ?? {} };
      } catch {}
    }
    const qmj = text("quilt.mod.json");
    if (qmj) {
      try {
        const j = JSON.parse(qmj).quilt_loader ?? {};
        const deps: Record<string, unknown> = {};
        for (const d of j.depends ?? []) if (typeof d === "object" && d.id) deps[d.id] = d.versions ?? "*";
        return { ...base, id: String(j.id), name: String(j.metadata?.name ?? j.id), version: String(j.version ?? ""), loader: "quilt", mc: deps.minecraft, deps };
      } catch {}
    }
    for (const toml of ["META-INF/neoforge.mods.toml", "META-INF/mods.toml"]) {
      const t = text(toml);
      if (!t) continue;
      const id = /modId\s*=\s*"([^"]+)"/.exec(t.slice(t.indexOf("[[mods]]")))?.[1];
      let version = /\[\[mods\]\][\s\S]*?\bversion\s*=\s*"([^"]+)"/.exec(t)?.[1] ?? "";
      if (version.includes("${")) {
        const mf = text("META-INF/MANIFEST.MF");
        version = /Implementation-Version:\s*(\S+)/.exec(mf ?? "")?.[1] ?? version;
      }
      if (id) return { ...base, id, name: /displayName\s*=\s*"([^"]+)"/.exec(t)?.[1] ?? id, version, loader: toml.includes("neoforge") ? "neoforge" : "forge" };
    }
    // OptiFine: its own classes, no mod metadata (or an old Forge one)
    if (byName.has("optifine/Config.class") || byName.has("net/optifine/Config.class") || [...byName.keys()].some((n) => n.startsWith("net/optifine/")) || /^optifine/i.test(file)) {
      const v = /OptiFine_([\d.]+)_HD_U_([A-Z]\d+(?:_pre\d+)?)/i.exec(file);
      return { ...base, id: "optifine", name: "OptiFine", version: v ? `${v[1]} HD U ${v[2]}` : "", loader: "optifine", mc: v?.[1] };
    }
    return null;
  });
}

const sha = (path: string, algo: "sha1" | "sha512") => createHash(algo).update(readFileSync(path)).digest("hex");

// ───────── where Minecraft lives ─────────
type Instance = { id: string; launcher: string; name: string; gameDir: string; mc: string; loader: string; loaderVersion: string; profileFile?: string; versionId?: string };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
const lsDirs = (p: string) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(p, d.name)); } catch { return []; } };

function vanillaDirs() {
  return WIN ? [join(APPDATA, ".minecraft")] : MAC ? [join(SUPPORT, "minecraft")] : [join(HOME, ".minecraft"), join(HOME, ".var", "app", "com.mojang.Minecraft", ".minecraft")];
}
function parseVersionId(v: string): { mc: string; loader: string; loaderVersion: string } {
  let m: RegExpExecArray | null;
  if ((m = /^fabric-loader-([\d.]+(?:[-+][\w.]+)?)-(.+)$/.exec(v))) return { loader: "fabric", loaderVersion: m[1]!, mc: m[2]! };
  if ((m = /^quilt-loader-([\d.]+(?:-[\w.]+)?)-(.+)$/.exec(v))) return { loader: "quilt", loaderVersion: m[1]!, mc: m[2]! };
  if ((m = /^neoforge-(\d+)\.(\d+)\.([\w.-]+)$/.exec(v))) return { loader: "neoforge", loaderVersion: `${m[1]}.${m[2]}.${m[3]}`, mc: `1.${m[1]}${m[2] === "0" ? "" : `.${m[2]}`}` };
  if ((m = /^([\d.]+)-forge-?([\d.]+.*)$/i.exec(v))) return { loader: "forge", loaderVersion: m[2]!, mc: m[1]! };
  if ((m = /^([\d.]+)-OptiFine_(.+)$/i.exec(v))) return { loader: "optifine", loaderVersion: m[2]!, mc: m[1]! };
  return { loader: "", loaderVersion: "", mc: v };
}
function vanilla(): Instance[] {
  const out: Instance[] = [];
  for (const dir of vanillaDirs()) {
    const lp = readJson(join(dir, "launcher_profiles.json"));
    if (!lp && !isDir(join(dir, "versions"))) continue;
    const latest = (() => { const vs = lsDirs(join(dir, "versions")).map((p) => basename(p)).filter((v) => /^1\.\d+(\.\d+)?$/.test(v)).sort(cmpVer); return vs[vs.length - 1] ?? ""; })();
    const seen = new Set<string>();
    const profiles = Object.entries((lp?.profiles ?? {}) as Record<string, any>).sort((a, b) => String(b[1].lastUsed ?? "").localeCompare(String(a[1].lastUsed ?? "")));
    for (const [key, p] of profiles) {
      const vid = String(p.lastVersionId ?? "");
      const v = vid === "latest-release" || vid === "latest-snapshot" ? { mc: latest, loader: "", loaderVersion: "" } : parseVersionId(vid);
      const gameDir = p.gameDir ? String(p.gameDir) : dir;
      const k = `${gameDir}|${v.loader}|${v.mc}`;
      if (seen.has(k) || (!v.loader && seen.size && !p.gameDir)) continue;
      seen.add(k);
      out.push({ id: `vanilla:${key}`, launcher: "Minecraft Launcher", name: p.name || (v.loader ? vid : vid === "latest-release" ? "Latest release" : vid), gameDir, ...v, profileFile: join(dir, "launcher_profiles.json"), versionId: vid });
    }
    if (!out.some((i) => i.profileFile === join(dir, "launcher_profiles.json"))) out.push({ id: `vanilla:${dir}`, launcher: "Minecraft Launcher", name: "Minecraft", gameDir: dir, mc: latest, loader: "", loaderVersion: "", profileFile: join(dir, "launcher_profiles.json") });
  }
  return out;
}
function mmcLike(launcher: string, roots: string[]): Instance[] {
  const out: Instance[] = [];
  for (const root of roots) {
    // Prism and MultiMC can keep instances elsewhere (InstanceDir in their .cfg)
    let instDir = join(root, "instances");
    for (const cfg of ["prismlauncher.cfg", "multimc.cfg"]) {
      try { const m = /^InstanceDir=(.+)$/m.exec(readFileSync(join(root, cfg), "utf8")); if (m) instDir = isAbsolute(m[1]!.trim()) ? m[1]!.trim() : join(root, m[1]!.trim()); } catch {}
    }
    for (const inst of lsDirs(instDir)) {
      const pack = readJson(join(inst, "mmc-pack.json"));
      if (!pack) continue;
      const comp = (uid: string) => (pack.components ?? []).find((c: any) => c.uid === uid)?.version ?? "";
      const loader = comp("net.fabricmc.fabric-loader") ? "fabric" : comp("org.quiltmc.quilt-loader") ? "quilt" : comp("net.neoforged") ? "neoforge" : comp("net.minecraftforge") ? "forge" : "";
      const loaderVersion = comp("net.fabricmc.fabric-loader") || comp("org.quiltmc.quilt-loader") || comp("net.neoforged") || comp("net.minecraftforge");
      let name = basename(inst);
      try { name = /^name=(.+)$/m.exec(readFileSync(join(inst, "instance.cfg"), "utf8"))?.[1]?.trim() || name; } catch {}
      const gameDir = isDir(join(inst, "minecraft")) ? join(inst, "minecraft") : join(inst, ".minecraft");
      out.push({ id: `${launcher}:${inst}`, launcher, name, gameDir, mc: comp("net.minecraft"), loader, loaderVersion });
    }
  }
  return out;
}
function curseforge(): Instance[] {
  const roots = WIN ? [join(HOME, "curseforge", "minecraft", "Instances"), join(HOME, "Documents", "curseforge", "minecraft", "Instances")] : [join(HOME, "Documents", "curseforge", "minecraft", "Instances"), join(HOME, "curseforge", "minecraft", "Instances")];
  const out: Instance[] = [];
  for (const root of roots) for (const inst of lsDirs(root)) {
    const j = readJson(join(inst, "minecraftinstance.json"));
    if (!j) continue;
    const bl = String(j.baseModLoader?.name ?? "");
    const loader = /^neoforge/i.test(bl) ? "neoforge" : /^fabric/i.test(bl) ? "fabric" : /^quilt/i.test(bl) ? "quilt" : /^forge/i.test(bl) ? "forge" : "";
    out.push({ id: `curseforge:${inst}`, launcher: "CurseForge", name: j.name || basename(inst), gameDir: inst, mc: String(j.gameVersion ?? j.baseModLoader?.minecraftVersion ?? ""), loader, loaderVersion: String(j.baseModLoader?.forgeVersion ?? bl.split("-")[1] ?? "") });
  }
  return out;
}
function modrinthApp(): Instance[] {
  const roots = WIN ? [join(APPDATA, "ModrinthApp"), join(APPDATA, "com.modrinth.theseus")] : MAC ? [join(SUPPORT, "ModrinthApp"), join(SUPPORT, "com.modrinth.theseus")] : [join(XDG, "ModrinthApp"), join(XDG, "com.modrinth.theseus")];
  const out: Instance[] = [];
  for (const root of roots) {
    const profiles = join(root, "profiles");
    if (!isDir(profiles)) continue;
    const meta = new Map<string, { name: string; mc: string; loader: string; loaderVersion: string }>();
    try {
      const { Database } = require("bun:sqlite");
      const db = new Database(join(root, "app.db"), { readonly: true });
      const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name));
      const rows = tables.has("instances") && tables.has("instance_content_sets")
        ? db.query("SELECT i.path AS path, i.name AS name, c.game_version AS mc, c.loader AS loader, c.loader_version AS lv FROM instances i LEFT JOIN instance_content_sets c ON c.id = i.applied_content_set_id").all()
        : tables.has("profiles") ? db.query("SELECT path, name, game_version AS mc, mod_loader AS loader, mod_loader_version AS lv FROM profiles").all() : [];
      for (const r of rows as any[]) meta.set(String(r.path), { name: r.name, mc: r.mc ?? "", loader: String(r.loader ?? "").toLowerCase().replace("vanilla", ""), loaderVersion: r.lv ?? "" });
      db.close();
    } catch {}
    for (const dir of lsDirs(profiles)) {
      const m = meta.get(basename(dir)) ?? meta.get(dir);
      const pj = m ? null : readJson(join(dir, "profile.json"));
      const md = pj?.metadata;
      out.push({ id: `modrinth:${dir}`, launcher: "Modrinth App", name: m?.name ?? md?.name ?? basename(dir), gameDir: dir, mc: m?.mc ?? md?.game_version ?? "", loader: m?.loader ?? String(md?.loader ?? "").replace("vanilla", ""), loaderVersion: m?.loaderVersion ?? md?.loader_version?.id ?? "" });
    }
  }
  return out;
}
function atlauncher(): Instance[] {
  const roots = WIN ? [join(APPDATA, "ATLauncher")] : MAC ? [join(SUPPORT, "ATLauncher")] : [join(XDG, "atlauncher"), join(HOME, ".var", "app", "com.atlauncher.ATLauncher", "data")];
  const out: Instance[] = [];
  for (const root of roots) for (const inst of lsDirs(join(root, "instances"))) {
    const j = readJson(join(inst, "instance.json"));
    if (!j) continue;
    const lv = j.launcher?.loaderVersion ?? {};
    out.push({ id: `atlauncher:${inst}`, launcher: "ATLauncher", name: j.launcher?.name ?? basename(inst), gameDir: inst, mc: String(j.id ?? j.minecraftVersion ?? ""), loader: String(lv.type ?? "").toLowerCase(), loaderVersion: String(lv.version ?? "") });
  }
  return out;
}
function prismRoots() {
  return WIN ? [join(APPDATA, "PrismLauncher")] : MAC ? [join(SUPPORT, "PrismLauncher")] : [join(XDG, "PrismLauncher"), join(HOME, ".var", "app", "org.prismlauncher.PrismLauncher", "data", "PrismLauncher")];
}
function multimcRoots() {
  return WIN ? [join(HOME, "MultiMC"), join(HOME, "Desktop", "MultiMC"), join(HOME, "Downloads", "MultiMC"), join(HOME, "Documents", "MultiMC"), "C:\\MultiMC"] : MAC ? [join(SUPPORT, "MultiMC")] : [join(XDG, "multimc"), join(HOME, "MultiMC")];
}
function custom(dir: string): Instance {
  // a folder picked by hand: read what its mods say about the game and loader
  const mods = listMods(join(dir, "mods"));
  const loaders = mods.map((j) => j.loader).filter((l) => l !== "optifine");
  const loader = loaders.includes("neoforge") ? "neoforge" : loaders.includes("forge") ? "forge" : loaders.includes("quilt") ? "quilt" : loaders.includes("fabric") ? "fabric" : "";
  const mcs = mods.map((j) => (typeof j.mc === "string" ? j.mc : Array.isArray(j.mc) ? j.mc[j.mc.length - 1] : "")).map((s) => /\d+\.\d+(\.\d+)?/.exec(String(s))?.[0]).filter(Boolean) as string[];
  const mc = mcs.sort(cmpVer).pop() ?? "";
  return { id: `folder:${dir}`, launcher: "Folder", name: basename(dir), gameDir: dir, mc, loader, loaderVersion: "" };
}

let lastList: Instance[] = [];
function instances(extra: string[]): Instance[] {
  const list = [...vanilla(), ...mmcLike("Prism Launcher", prismRoots()), ...mmcLike("MultiMC", multimcRoots()), ...curseforge(), ...modrinthApp(), ...atlauncher(), ...extra.filter(isDir).map(custom)];
  lastList = list;
  return list;
}

function listMods(dir: string): Jar[] {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out: Jar[] = [];
  for (const n of names) {
    if (!/\.jar(\.disabled)?$/i.test(n)) continue;
    const j = readJar(join(dir, n));
    if (j) out.push(j);
  }
  return out;
}

// ───────── shader packs ─────────
type Pack = { name: string; where: "shaderpacks" | "mods" | "resourcepacks"; ok: boolean; note: string; nested?: string; kind: "zip" | "folder" };
function inspectPack(path: string, where: Pack["where"]): Pack | null {
  const name = basename(path);
  if (isDir(path)) {
    if (where !== "shaderpacks") return null;
    return { name, where, kind: "folder", ok: isDir(join(path, "shaders")), note: isDir(join(path, "shaders")) ? "" : "No shaders folder inside, so Iris won’t list it." };
  }
  if (!/\.zip$/i.test(name)) return null;
  return withZip(path, (fd, entries) => {
    const root = entries.some((e) => e.name.startsWith("shaders/"));
    if (root) return { name, where, kind: "zip" as const, ok: where === "shaderpacks", note: where === "shaderpacks" ? "" : `A shader pack in the ${where} folder. It belongs in shaderpacks.` };
    const inner = entries.find((e) => /\.zip$/i.test(e.name) && !e.name.includes("/"));
    const deeper = entries.find((e) => /^[^/]+\/shaders\//.test(e.name));
    if (where !== "shaderpacks") return inner || deeper ? { name, where, kind: "zip" as const, ok: false, note: `Looks like a shader pack in the ${where} folder.`, nested: inner?.name } : null;
    if (inner) return { name, where, kind: "zip" as const, ok: false, note: "The pack is zipped inside another zip.", nested: inner.name };
    if (deeper) return { name, where, kind: "zip" as const, ok: true, note: "" };
    return { name, where, kind: "zip" as const, ok: false, note: "No shaders folder inside, so it isn’t a shader pack." };
  }) ?? { name, where, kind: "zip", ok: false, note: "The zip is damaged." };
}
function packs(gameDir: string): Pack[] {
  const out: Pack[] = [];
  for (const where of ["shaderpacks", "mods", "resourcepacks"] as const) {
    let names: string[] = [];
    try { names = readdirSync(join(gameDir, where)); } catch { continue; }
    for (const n of names) { const p = inspectPack(join(gameDir, where, n), where); if (p) out.push(p); }
  }
  return out;
}

// ───────── Modrinth ─────────
const cache = new Map<string, { at: number; value: unknown }>();
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const key = `${init?.method ?? "GET"} ${path} ${init?.body ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value as T;
  const res = await fetch(API + path, { ...init, headers: { "User-Agent": UA, "content-type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return null as T;
  if (!res.ok) throw new Error(`Modrinth answered ${res.status}.`);
  const value = (await res.json()) as T;
  cache.set(key, { at: Date.now(), value });
  return value;
}
type MVersion = { id: string; project_id: string; version_number: string; game_versions: string[]; loaders: string[]; date_published: string; dependencies: { project_id: string | null; version_id: string | null; dependency_type: string }[]; files: { url: string; filename: string; primary: boolean; size: number; hashes: { sha512: string; sha1: string } }[] };
const PROJECT: Record<string, string> = { iris: "YL57xq9U", sodium: "AANobbMI" };
const loadersFor = (loader: string) => (loader === "quilt" ? ["quilt", "fabric"] : [loader]);
async function newest(slug: string, loader: string, mc: string): Promise<MVersion | null> {
  const list = await api<MVersion[]>(`/project/${slug}/version?loaders=${encodeURIComponent(JSON.stringify(loadersFor(loader)))}&game_versions=${encodeURIComponent(JSON.stringify([mc]))}`);
  return list?.[0] ?? null;
}
/** Iris and the Sodium it was built against, for this game and loader. */
async function target(loader: string, mc: string) {
  if (!mc || !["fabric", "quilt", "neoforge"].includes(loader)) return null;
  const iris = await newest("iris", loader, mc);
  if (!iris) return { iris: null, sodium: await newest("sodium", loader, mc) };
  const dep = iris.dependencies.find((d) => d.project_id === PROJECT.sodium && d.dependency_type === "required");
  const sodium = dep?.version_id ? await api<MVersion>(`/version/${dep.version_id}`) : await newest("sodium", loader, mc);
  return { iris, sodium };
}
async function identify(paths: string[]): Promise<Record<string, MVersion>> {
  if (!paths.length) return {};
  const hashes = new Map(paths.map((p) => [sha(p, "sha512"), p] as const));
  const res = await api<Record<string, MVersion>>("/version_files", { method: "POST", body: JSON.stringify({ hashes: [...hashes.keys()], algorithm: "sha512" }) }).catch(() => ({}) as Record<string, MVersion>);
  const out: Record<string, MVersion> = {};
  for (const [h, v] of Object.entries(res ?? {})) out[basename(hashes.get(h)!)] = v;
  return out;
}

// ───────── what keeps the Shader Packs button away ─────────
type Action = { kind: "move-out"; file: string } | { kind: "download"; version: MVersion; replaces?: string[] } | { kind: "pack-move"; from: string; name: string } | { kind: "pack-unnest"; name: string; inner: string } | { kind: "fabric"; mc: string };
type Finding = { id: string; level: "problem" | "ok" | "info"; title: string; now?: string; why: string; fix?: string; actions?: Action[]; help?: string };
const fmt = (j: Jar) => `${j.file}`;
const mcOf = (j: Jar, mv?: MVersion) => (mv ? mv.game_versions : typeof j.mc === "string" ? [j.mc] : Array.isArray(j.mc) ? (j.mc as string[]) : []);
const fitsMc = (j: Jar, mc: string, mv?: MVersion) => (mv ? mv.game_versions.includes(mc) : j.mc === undefined ? !/mc(\d+\.\d+(\.\d+)?)/.test(j.file) || /mc(\d+\.\d+(\.\d+)?)/.exec(j.file)![1] === mc : predOk(mc, j.mc));
const LAUNCHER_HELP: Record<string, string> = {
  "Prism Launcher": "In Prism Launcher, make a new instance of this Minecraft version and pick Fabric as its mod loader (or Edit › Version › Install Fabric on a copy of this one).",
  MultiMC: "In MultiMC, make a new instance of this Minecraft version, then Edit Instance › Version › Install Fabric.",
  CurseForge: "In CurseForge, Create Custom Profile with this Minecraft version and Fabric as the mod loader.",
  "Modrinth App": "In the Modrinth App, make a new instance with this Minecraft version and the Fabric loader.",
  ATLauncher: "In ATLauncher, Vanilla Packs › this Minecraft version › Fabric, then Create Instance.",
  Folder: "Install Fabric for this Minecraft version (fabricmc.net/use) and point it at this folder.",
};

async function check(inst: Instance) {
  const modsDir = join(inst.gameDir, "mods");
  const jars = listMods(modsDir).filter((j) => !j.disabled);
  const of = (...ids: string[]) => jars.filter((j) => ids.includes(j.id.toLowerCase()));
  const iris = of("iris"), sodium = of("sodium"), optifine = of("optifine"), optifabric = of("optifabric"), embeddium = of("embeddium", "rubidium", "magnesium"), oculus = of("oculus");
  const known = [...iris, ...sodium, ...optifine, ...embeddium, ...oculus];
  let mv: Record<string, MVersion> = {};
  let offline = "";
  try { mv = await identify(known.map((j) => join(modsDir, j.file))); } catch (e) { offline = (e as Error).message; }
  let want: Awaited<ReturnType<typeof target>> = null;
  try { want = await target(inst.loader, inst.mc); } catch (e) { offline = (e as Error).message; }
  const f: Finding[] = [];
  const mc = inst.mc;
  const loaderName = { fabric: "Fabric", quilt: "Quilt", neoforge: "NeoForge", forge: "Forge", optifine: "OptiFine" }[inst.loader] ?? "no mod loader";
  const installBoth = (replaces: string[]): Action[] => want?.iris && want.sodium ? [{ kind: "download", version: want.sodium, replaces: sodium.map((j) => j.file).filter((x) => replaces.includes(x)) }, { kind: "download", version: want.iris, replaces: iris.map((j) => j.file).filter((x) => replaces.includes(x)) }] : [];
  const vname = (v?: MVersion | null) => (v ? v.version_number.replace(/^mc[\d.]+-/, "").replace(/[-+](fabric|neoforge|quilt|forge)$/i, "").replace(/\+.*$/, "") : "");

  // 1. the loader
  if (!inst.loader || inst.loader === "optifine") {
    if (inst.loader === "optifine") f.push({ id: "loader", level: "info", title: "This profile runs OptiFine", now: `Minecraft ${mc}`, why: "OptiFine has its own shaders: Options › Video Settings › Shaders. Iris needs Fabric instead." });
    else if (inst.launcher === "Minecraft Launcher" && mc) {
      f.push({ id: "loader", level: "problem", title: "No mod loader", now: `Minecraft ${mc}, plain`, why: "Shaders need Iris, and Iris runs on Fabric. Plain Minecraft has no Shader Packs button.", fix: want?.iris ? `Add a Fabric ${mc} profile to the Minecraft Launcher, with Iris ${vname(want.iris)} and Sodium ${vname(want.sodium)}` : `Add a Fabric ${mc} profile to the Minecraft Launcher`, actions: [{ kind: "fabric", mc }] });
    } else f.push({ id: "loader", level: "problem", title: "No mod loader", now: mc ? `Minecraft ${mc}, plain` : "Plain Minecraft", why: "Shaders need Iris, and Iris runs on Fabric (or NeoForge).", help: LAUNCHER_HELP[inst.launcher] });
  } else if (inst.loader === "forge") {
    f.push({ id: "loader", level: "problem", title: "Forge can’t run Iris", now: `Forge ${inst.loaderVersion} for ${mc}`, why: oculus.length ? "Oculus is the Forge version of Iris, and it’s here." : `Iris is made for Fabric and NeoForge. On Forge the choices are Oculus with Embeddium (older versions only) or OptiFine.`, help: oculus.length ? undefined : LAUNCHER_HELP[inst.launcher] });
  } else f.push({ id: "loader", level: "ok", title: `${loaderName} ${inst.loaderVersion}`.trim(), now: `Minecraft ${mc}`, why: "" });

  const irisOk = ["fabric", "quilt", "neoforge"].includes(inst.loader);
  // 2. OptiFine beside Sodium / Iris
  if (optifine.length && (iris.length || sodium.length || embeddium.length)) {
    f.push({ id: "optifine", level: "problem", title: "OptiFine is here with Sodium or Iris", now: optifine.map(fmt).join(", "), why: "They change the same parts of the game, so it crashes or the Shader Packs button goes missing. Iris runs OptiFine shader packs.", fix: "Move OptiFine out (into the backup)", actions: [...optifine, ...optifabric].map((j) => ({ kind: "move-out" as const, file: j.file })) });
  } else if (optifine.length && irisOk && !optifabric.length) {
    f.push({ id: "optifine", level: "problem", title: `OptiFine can’t load on ${loaderName}`, now: optifine.map(fmt).join(", "), why: `OptiFine isn’t a ${loaderName} mod, so it doesn’t start and there are no shaders.`, fix: want?.iris ? `Swap it for Iris ${vname(want.iris)} and Sodium ${vname(want.sodium)}` : undefined, actions: want?.iris ? [...optifine.map((j) => ({ kind: "move-out" as const, file: j.file })), ...installBoth([])] : undefined });
  }
  // 3. Embeddium beside Iris (Iris 1.8+ refuses it)
  if (embeddium.length && iris.length) f.push({ id: "embeddium", level: "problem", title: `${embeddium[0]!.name} is here with Iris`, now: embeddium.map(fmt).join(", "), why: "Iris needs Sodium itself and refuses Embeddium.", fix: want?.sodium ? `Move ${embeddium[0]!.name} out and use Sodium ${vname(want.sodium)}` : `Move ${embeddium[0]!.name} out`, actions: [...embeddium.map((j) => ({ kind: "move-out" as const, file: j.file })), ...(want?.sodium && !sodium.length ? [{ kind: "download" as const, version: want.sodium }] : [])] });

  // 4. Iris and Sodium themselves
  if (irisOk && !(optifine.length && !iris.length && !sodium.length && optifabric.length)) {
    const dupes = (list: Jar[]) => list.length > 1;
    const wrongIris = iris.filter((j) => !fitsMc(j, mc, mv[j.file]) || (mv[j.file] && !mv[j.file]!.loaders.some((l) => loadersFor(inst.loader).includes(l))));
    const wrongSodium = sodium.filter((j) => !fitsMc(j, mc, mv[j.file]) || (mv[j.file] && !mv[j.file]!.loaders.some((l) => loadersFor(inst.loader).includes(l))));
    // Iris says which Sodium it works with (fabric.mod.json), or Modrinth does
    const irisJar = iris[0];
    const mismatch = !!irisJar && !!sodium[0] && !wrongIris.length && !wrongSodium.length && (irisJar.deps.sodium !== undefined ? !predOk(sodium[0].version.split("+")[0]!, irisJar.deps.sodium) : (() => {
      const pinned = mv[irisJar.file]?.dependencies.find((d) => d.project_id === PROJECT.sodium)?.version_id;
      const have = mv[sodium[0].file];
      return !!(pinned && have && pinned !== have.id && parseVer(have.version_number.replace(/^mc[\d.]+-/, "")).nums.slice(0, 2).join(".") !== parseVer((want?.sodium?.version_number ?? "").replace(/^mc[\d.]+-/, "")).nums.slice(0, 2).join("."));
    })());
    if (!want?.iris && !iris.length && !oculus.length) {
      f.push({ id: "iris", level: "problem", title: "Iris isn’t installed", now: "", why: offline ? `Couldn’t ask Modrinth which Iris fits: ${offline}` : `Iris isn’t made for Minecraft ${mc} on ${loaderName} yet. Shaders work on the newest version Iris supports.` });
    } else if (!iris.length && !oculus.length) {
      f.push({ id: "iris", level: "problem", title: "Iris isn’t installed", now: sodium.length ? `Sodium ${sodium[0]!.version}, no Iris` : "No Iris", why: "Iris is the mod that adds the Shader Packs button. It needs Sodium beside it.", fix: `Install Iris ${vname(want!.iris)}${sodium.length && !wrongSodium.length && !mismatch && want!.sodium && sodium[0]!.version.startsWith(vname(want!.sodium).replace(/^mc[\d.]+-/, "").split(".").slice(0, 2).join(".")) ? "" : ` and Sodium ${vname(want!.sodium)}`}`, actions: (() => { const keepSodium = sodium.length && !wrongSodium.length && want!.sodium && sodium[0]!.version.startsWith(vname(want!.sodium).replace(/^mc[\d.]+-/, "").split(".").slice(0, 2).join(".")); return keepSodium ? [{ kind: "download" as const, version: want!.iris! }] : installBoth(sodium.map((j) => j.file)); })() });
    } else if (iris.length) {
      if (wrongIris.length || wrongSodium.length) {
        const bad = [...wrongIris, ...wrongSodium];
        f.push({ id: "version", level: "problem", title: `Made for another Minecraft version`, now: bad.map((j) => `${j.name} for ${mcOf(j, mv[j.file]).slice(-2).join(", ") || "?"}`).join(" · "), why: `This is Minecraft ${mc}. A shader mod built for another version doesn’t load, so the Shader Packs button is missing.`, fix: want?.iris ? `Replace with Iris ${vname(want.iris)} and Sodium ${vname(want.sodium)} for ${mc}` : undefined, actions: want?.iris ? installBoth([...iris, ...sodium].map((j) => j.file)) : undefined });
      } else if (!sodium.length && !embeddium.length) {
        f.push({ id: "sodium", level: "problem", title: "Sodium is missing", now: `Iris ${irisJar!.version}, no Sodium`, why: "Iris needs Sodium to start.", fix: want?.sodium ? `Install Sodium ${vname(want.sodium)}` : undefined, actions: want?.sodium ? [{ kind: "download", version: want.sodium }] : undefined });
      } else if (mismatch) {
        f.push({ id: "pair", level: "problem", title: "Iris and Sodium don’t match", now: `Iris ${irisJar!.version} · Sodium ${sodium[0]!.version}`, why: `This Iris needs Sodium ${[irisJar!.deps.sodium].flat().join(" or ") || "of its own release"}.`, fix: want?.iris ? `Update both: Iris ${vname(want.iris)}, Sodium ${vname(want.sodium)}` : undefined, actions: want?.iris ? installBoth([...iris, ...sodium].map((j) => j.file)) : undefined });
      } else f.push({ id: "iris", level: "ok", title: `Iris ${irisJar!.version.split("+")[0]} and Sodium ${sodium[0]?.version.split("+")[0] ?? ""}`, now: `for ${mc}`, why: "" });
      if (dupes(iris) || dupes(sodium)) {
        const extra = [...iris.slice(0).sort((a, b) => cmpVer(b.version, a.version)).slice(1), ...sodium.slice(0).sort((a, b) => cmpVer(b.version, a.version)).slice(1)];
        if (extra.length && !(wrongIris.length || wrongSodium.length || mismatch)) f.push({ id: "dupes", level: "problem", title: "Two copies of the same mod", now: extra.map(fmt).join(", "), why: "Two versions of one mod stop the game from starting.", fix: "Move the older copies out", actions: extra.map((j) => ({ kind: "move-out" as const, file: j.file })) });
      }
      // Fabric Loader too old for these jars
      const needLoader = [...iris, ...sodium].map((j) => j.deps.fabricloader).find((p) => p && inst.loader === "fabric" && inst.loaderVersion && !predOk(inst.loaderVersion, p));
      if (needLoader) f.push({ id: "fabricloader", level: "problem", title: "Fabric Loader is too old", now: `Fabric Loader ${inst.loaderVersion}`, why: `These mods need Fabric Loader ${[needLoader].flat().join(" or ")}.`, help: inst.launcher === "Minecraft Launcher" ? "Run the Fabric installer again (fabricmc.net/use) for this Minecraft version." : `Update Fabric Loader in ${inst.launcher}’s settings for this instance.` });
    }
  }

  // 5. shader packs
  const ps = packs(inst.gameDir);
  for (const p of ps.filter((p) => !p.ok && p.where !== "shaderpacks")) f.push({ id: `pack:${p.where}/${p.name}`, level: "problem", title: `${p.name} is in the ${p.where} folder`, now: "", why: "Shader packs go in the shaderpacks folder, or Iris doesn’t list them.", fix: "Move it to shaderpacks", actions: [{ kind: "pack-move", from: p.where, name: p.name }] });
  for (const p of ps.filter((p) => p.where === "shaderpacks" && p.nested)) f.push({ id: `pack:nest/${p.name}`, level: "problem", title: `${p.name} has the pack zipped inside it`, now: p.nested!, why: "Iris only lists a pack whose shaders folder is at the top of the zip.", fix: `Take ${p.nested} out into shaderpacks`, actions: [{ kind: "pack-unnest", name: p.name, inner: p.nested! }] });

  return {
    instance: { ...inst, gameShown: shown(inst.gameDir) },
    findings: f.map(({ actions, ...rest }) => ({ ...rest, fixable: !!actions?.length })),
    mods: { total: listMods(modsDir).length, known: known.map((j) => ({ file: j.file, name: j.name, version: j.version, mc: mcOf(j, mv[j.file]).slice(-3), modrinth: !!mv[j.file] })) },
    packs: ps.filter((p) => p.where === "shaderpacks"),
    target: want?.iris ? { iris: want.iris.version_number.replace(/^mc[\d.]+-/, "").replace(/[-+](fabric|neoforge|quilt|forge)$/i, "").replace(/\+.*$/, ""), sodium: want.sodium ? want.sodium.version_number.replace(/^mc[\d.]+-/, "").replace(/[-+](fabric|neoforge|quilt|forge)$/i, "").replace(/\+.*$/, "") : "" } : null,
    offline,
    running: await minecraftRunning(),
    undo: !!journalFor(inst.gameDir),
    _actions: Object.fromEntries(f.filter((x) => x.actions?.length).map((x) => [x.id, x.actions!])),
  };
}

async function minecraftRunning(): Promise<boolean> {
  try {
    if (WIN) {
      const p = Bun.spawn(["tasklist", "/FI", "IMAGENAME eq javaw.exe", "/NH"], { stdout: "pipe", stderr: "ignore" });
      return (await new Response(p.stdout).text()).toLowerCase().includes("javaw.exe");
    }
    const p = Bun.spawn(["ps", "-A", "-o", "args="], { stdout: "pipe", stderr: "ignore" });
    return (await new Response(p.stdout).text()).split("\n").some((l) => /java/i.test(l) && /(net\.minecraft|minecraft\.client|\.minecraft|cpw\.mods|fabric|quilt|knot)/i.test(l));
  } catch {
    return false;
  }
}

// ───────── fixing, with a backup and a journal for Undo ─────────
type Journal = { gameDir: string; backup: string; at: number; added: { path: string; sha512: string }[]; moved: { from: string; to: string }[]; profiles?: { file: string; copy: string }; versionDirs: string[] };
const journalPath = (gameDir: string) => join(DATA, `undo-${createHash("sha1").update(gameDir).digest("hex").slice(0, 16)}.json`);
const journalFor = (gameDir: string): Journal | null => readJson(journalPath(gameDir));

/** A name in `dir` nothing has yet: `name`, else "name (2).ext" and on. */
function freeIn(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return join(dir, name);
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 2; ; n++) if (!existsSync(join(dir, `${stem} (${n})${ext}`))) return join(dir, `${stem} (${n})${ext}`);
}

/**
 * Downloads a Modrinth file into `dir`. A file already there under that name is never written over: the same file
 * stays as it is (`existed`, so Undo leaves it), and a different one is moved out first (`moveOut`, which Undo puts back).
 */
async function download(v: MVersion, dir: string, moveOut: (path: string) => void): Promise<{ path: string; sha512: string; existed: boolean }> {
  const file = v.files.find((x) => x.primary) ?? v.files[0];
  if (!file) throw new Error(`Modrinth lists no file for ${v.version_number}.`);
  const res = await fetch(file.url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Couldn’t download ${file.filename} (${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha512").update(bytes).digest("hex");
  if (got !== file.hashes.sha512) throw new Error(`${file.filename} didn’t match the checksum Modrinth gives, so it wasn’t installed.`);
  if (!/^[\w.+\-]+\.jar$/.test(file.filename)) throw new Error("Modrinth gave an odd file name.");
  const dest = join(dir, file.filename);
  if (existsSync(dest)) {
    if (sha(dest, "sha512") === got) return { path: dest, sha512: got, existed: true };
    moveOut(dest);
  }
  writeFileSync(dest + ".part", bytes);
  renameSync(dest + ".part", dest);
  return { path: dest, sha512: got, existed: false };
}

async function installFabric(inst: Instance, mc: string, j: Journal) {
  const dir = dirname(inst.profileFile!);
  const loaders = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mc)}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : [])) as { loader: { version: string; stable: boolean } }[];
  const loader = loaders.find((l) => l.loader.stable) ?? loaders[0];
  if (!loader) throw new Error(`Fabric isn’t made for Minecraft ${mc} yet.`);
  const profile = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mc)}/${encodeURIComponent(loader.loader.version)}/profile/json`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : null)) as { id: string } | null;
  if (!profile?.id) throw new Error("Couldn’t get Fabric’s launcher profile.");
  // what the Fabric installer does: the version's JSON (the launcher fetches the libraries it names) and a profile
  const vdir = join(dir, "versions", profile.id);
  if (!existsSync(vdir)) { mkdirSync(vdir, { recursive: true }); j.versionDirs.push(vdir); }
  writeFileSync(join(vdir, `${profile.id}.json`), JSON.stringify(profile, null, 2));
  if (!existsSync(join(vdir, `${profile.id}.jar`))) writeFileSync(join(vdir, `${profile.id}.jar`), "");
  const copy = join(j.backup, "launcher_profiles.json");
  if (existsSync(inst.profileFile!)) { copyFileSync(inst.profileFile!, copy); j.profiles = { file: inst.profileFile!, copy }; }
  const lp = readJson(inst.profileFile!) ?? { profiles: {} };
  lp.profiles ??= {};
  const now = new Date().toISOString();
  lp.profiles[`fabric-loader-${mc}`] = { ...(lp.profiles[`fabric-loader-${mc}`] ?? {}), name: `Fabric ${mc}`, type: "custom", lastVersionId: profile.id, icon: "Furnace", created: now, lastUsed: now };
  writeFileSync(inst.profileFile!, JSON.stringify(lp, null, 2));
  return { ...inst, loader: "fabric", loaderVersion: loader.loader.version, mc, versionId: profile.id };
}

async function fix(id: string, ids: string[]) {
  const inst = lastList.find((i) => i.id === id);
  if (!inst) throw new Error("That instance isn’t there anymore. Check again.");
  if (await minecraftRunning()) throw new Error("Close Minecraft first. While it runs, its mods can’t be changed.");
  const result = await check(inst);
  const chosen = ids.flatMap((x) => result._actions[x] ?? []);
  if (!chosen.length) throw new Error("Nothing to fix.");
  const modsDir = join(inst.gameDir, "mods");
  mkdirSync(modsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const backup = join(inst.gameDir, "stella-backups", `mods-${stamp}`);
  mkdirSync(backup, { recursive: true });
  cpSync(modsDir, join(backup, "mods"), { recursive: true });
  const j: Journal = { gameDir: inst.gameDir, backup, at: Date.now(), added: [], moved: [], versionDirs: [] };
  const moveOut = (from: string) => {
    if (!existsSync(from)) return;
    mkdirSync(join(backup, "moved-out"), { recursive: true });
    const to = freeIn(join(backup, "moved-out"), basename(from));
    renameSync(from, to);
    j.moved.push({ from, to });
  };
  const done: string[] = [];
  try {
    let current = inst;
    for (const a of chosen) {
      if (a.kind === "fabric") {
        current = await installFabric(inst, a.mc, j);
        const want = await target("fabric", a.mc);
        for (const v of [want?.sodium, want?.iris]) {
          if (!v) continue;
          const got = await download(v, modsDir, moveOut);
          if (!got.existed) j.added.push({ path: got.path, sha512: got.sha512 });
        }
        done.push(`Fabric ${current.loaderVersion}`);
      } else if (a.kind === "move-out") { moveOut(join(modsDir, a.file)); done.push(`moved ${a.file} out`); }
      else if (a.kind === "download") {
        const file = a.version.files.find((x) => x.primary) ?? a.version.files[0];
        for (const r of a.replaces ?? []) if (r !== file?.filename) moveOut(join(modsDir, r));
        if (file && existsSync(join(modsDir, file.filename))) { done.push(`${file.filename} was already there`); continue; }
        const got = await download(a.version, modsDir, moveOut);
        if (!got.existed) j.added.push({ path: got.path, sha512: got.sha512 });
        done.push(file?.filename ?? a.version.version_number);
      } else if (a.kind === "pack-move") {
        const from = join(inst.gameDir, a.from, a.name), to = join(inst.gameDir, "shaderpacks", a.name);
        mkdirSync(dirname(to), { recursive: true });
        if (existsSync(to)) throw new Error(`${a.name} is already in shaderpacks.`);
        renameSync(from, to);
        j.moved.push({ from, to: to });
        done.push(`moved ${a.name} to shaderpacks`);
      } else if (a.kind === "pack-unnest") {
        const outer = join(inst.gameDir, "shaderpacks", a.name);
        const inner = withZip(outer, (fd, entries) => { const e = entries.find((x) => x.name === a.inner); return e ? zipRead(fd, e, 1024 * 1024 * 1024) : null; });
        if (!inner) throw new Error(`Couldn’t read ${a.inner} inside ${a.name}.`);
        // The outer zip goes first (the inner one can have its very name), then the pack takes a name nothing has.
        moveOut(outer);
        const dest = freeIn(join(inst.gameDir, "shaderpacks"), basename(a.inner));
        writeFileSync(dest, inner, { flag: "wx" });
        j.added.push({ path: dest, sha512: createHash("sha512").update(inner).digest("hex") });
        done.push(`took ${basename(a.inner)} out of ${a.name}`);
      }
    }
  } finally {
    writeFileSync(journalPath(inst.gameDir), JSON.stringify(j));
  }
  return { done, backup: shown(backup) };
}

function undo(id: string) {
  const inst = lastList.find((i) => i.id === id);
  if (!inst) throw new Error("That instance isn’t there anymore.");
  const j = journalFor(inst.gameDir);
  if (!j) throw new Error("There’s nothing to undo.");
  // files this App put in go only if they're still exactly what it put there
  for (const a of j.added) if (existsSync(a.path) && sha(a.path, "sha512") === a.sha512) rmSync(a.path);
  for (const m of [...j.moved].reverse()) if (existsSync(m.to) && !existsSync(m.from)) { mkdirSync(dirname(m.from), { recursive: true }); renameSync(m.to, m.from); }
  if (j.profiles && existsSync(j.profiles.copy)) copyFileSync(j.profiles.copy, j.profiles.file);
  for (const d of j.versionDirs) if (existsSync(d)) rmSync(d, { recursive: true });
  rmSync(journalPath(inst.gameDir));
  return { restored: true, backup: shown(j.backup) };
}

function reveal(path: string) {
  mkdirSync(path, { recursive: true });
  Bun.spawn(WIN ? ["explorer.exe", path] : MAC ? ["open", path] : ["xdg-open", path], { stdout: "ignore", stderr: "ignore" });
  return { ok: true };
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 180,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
      const body = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as { id?: string; ids?: string[]; extra?: string[]; path?: string; folder?: string };
      if (url.pathname === "/instances") return Response.json({ instances: instances(Array.isArray(body.extra) ? body.extra : []).map((i) => ({ ...i, gameShown: shown(i.gameDir) })) });
      if (url.pathname === "/check") {
        if (!lastList.length) instances(Array.isArray(body.extra) ? body.extra : []);
        const inst = lastList.find((i) => i.id === body.id);
        if (!inst) throw new Error("That instance isn’t there anymore.");
        const { _actions, ...r } = await check(inst);
        return Response.json(r);
      }
      if (url.pathname === "/fix") return Response.json(await fix(String(body.id), body.ids ?? []));
      if (url.pathname === "/undo") return Response.json(undo(String(body.id)));
      if (url.pathname === "/reveal") {
        const inst = lastList.find((i) => i.id === body.id);
        if (!inst) throw new Error("That instance isn’t there anymore.");
        return Response.json(reveal(join(inst.gameDir, body.folder === "mods" ? "mods" : "shaderpacks")));
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const msg = code === "EBUSY" || code === "EPERM" || code === "EACCES" ? "A file is in use or locked. Close Minecraft and its launcher, then try again." : (error as Error)?.message || String(error);
      return Response.json({ error: msg });
    }
    return new Response("not found", { status: 404 });
  },
});