// Silence Cutter's helper: runs ffmpeg for the App (find pauses, plan the cut, render it). It
// answers only the App (X-Stella-Helper-Token) on 127.0.0.1. ffmpeg comes from this computer when
// it has a capable one, else a static build is downloaded once (checksum-verified) into the
// helper's own data folder. Nothing is ever overwritten or deleted except this helper's own
// half-written files.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const DATA = process.env.STELLA_HELPER_DATA || join(tmpdir(), "stella-silence-cutter");
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const EXE = WIN ? ".exe" : "";
const ENGINE_DIR = join(DATA, "engine");
const WORK_DIR = join(DATA, "work");
mkdirSync(DATA, { recursive: true });

// ───────────────────────── processes ─────────────────────────

type Run = { child: ChildProcess; done: Promise<{ code: number | null; stderr: string }> };

function run(cmd: string, args: string[], opts: { onStdout?: (chunk: Buffer) => void; cwd?: string } = {}): Run {
  const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], cwd: opts.cwd ?? DATA });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
    if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
  });
  if (opts.onStdout) child.stdout?.on("data", opts.onStdout);
  else child.stdout?.resume();
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.once("error", (error) => resolve({ code: -1, stderr: `${stderr}\n${error.message}` }));
    child.once("close", (code) => resolve({ code, stderr }));
  });
  return { child, done };
}

async function output(cmd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  const r = run(cmd, args, { onStdout: (d) => (stdout += d.toString("utf8")) });
  const timer = setTimeout(() => r.child.kill("SIGKILL"), 60_000);
  const { code, stderr } = await r.done;
  clearTimeout(timer);
  return { code, stdout, stderr };
}

const stop = (r: Run | null) => {
  try {
    r?.child.kill("SIGKILL");
  } catch {}
};

/** The useful last line of ffmpeg's errors, in words a person can act on. */
function explain(stderr: string): string {
  const text = stderr.toLowerCase();
  if (text.includes("no space left")) return "The disk is full. Free some space and try again.";
  if (text.includes("permission denied") || text.includes("access is denied")) return "Stella isn't allowed to read or write there. Try another folder.";
  if (text.includes("invalid data found") || text.includes("moov atom not found")) return "This file looks damaged or isn't a video or audio file.";
  if (text.includes("does not contain any stream") || text.includes("matches no streams")) return "This file has no sound to work with.";
  if (text.includes("no such file")) return "The file isn't there any more. Was it moved or renamed?";
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(-1)[0]?.slice(0, 300) || "ffmpeg stopped unexpectedly.";
}

// ───────────────────────── the engine (ffmpeg) ─────────────────────────

type Engine = { ffmpeg: string; ffprobe: string; source: "system" | "downloaded"; version: string; concatScript: "slash" | "script" };
type Install = { state: "idle" | "downloading" | "verifying" | "unpacking" | "failed"; received: number; total: number; error?: string };

let engine: Engine | null = null;
let checking: Promise<Engine | null> | null = null;
let install: Install = { state: "idle", received: 0, total: 0 };
let installAbort: AbortController | null = null;

async function probeEngine(ffmpeg: string, ffprobe: string, source: Engine["source"]): Promise<Engine | null> {
  if (!existsSync(ffmpeg) || !existsSync(ffprobe)) return null;
  try {
    const v = await output(ffmpeg, ["-hide_banner", "-version"]);
    if (v.code !== 0) return null;
    const version = /ffmpeg version (\S+)/.exec(v.stdout)?.[1] ?? "unknown";
    const major = /^n?(\d+)\./.exec(version) ? Number(/^n?(\d+)\./.exec(version)![1]) : /^N-|git|^\d{4}-/.test(version) ? 99 : 0;
    if (source === "system" && major < 5) return null;
    const enc = await output(ffmpeg, ["-hide_banner", "-encoders"]);
    if (!/ libx264 /.test(enc.stdout) || !/ libmp3lame /.test(enc.stdout) || !/ aac /.test(enc.stdout)) return null;
    const p = await output(ffprobe, ["-version"]);
    if (p.code !== 0) return null;
    return { ffmpeg, ffprobe, source, version, concatScript: major >= 7 ? "slash" : "script" };
  } catch {
    return null;
  }
}

function which(name: string): string | null {
  const found = Bun.which(name);
  if (found) return found;
  const extra = MAC ? ["/opt/homebrew/bin", "/usr/local/bin"] : WIN ? [] : ["/usr/local/bin", "/usr/bin", "/snap/bin"];
  for (const dir of extra) if (existsSync(join(dir, name + EXE))) return join(dir, name + EXE);
  return null;
}

async function findEngine(): Promise<Engine | null> {
  const bin = join(ENGINE_DIR, "bin");
  const own = await probeEngine(join(bin, "ffmpeg" + EXE), join(bin, "ffprobe" + EXE), "downloaded");
  if (own) return own;
  const ff = which("ffmpeg");
  const fp = which("ffprobe");
  if (ff && fp) return await probeEngine(ff, fp, "system");
  return null;
}

async function getEngine(): Promise<Engine | null> {
  if (engine) return engine;
  checking ??= findEngine().finally(() => (checking = null));
  engine = await checking;
  return engine;
}

type Asset = { url: string; sha256Url: string; name: string; kind: "zip" | "tar.xz" };

/** Where this computer's static ffmpeg comes from. */
function assets(): Asset[] {
  const arm = process.arch === "arm64";
  if (MAC) {
    const arch = arm ? "arm64" : "amd64";
    return ["ffmpeg", "ffprobe"].map((tool) => ({
      url: `https://ffmpeg.martin-riedl.de/redirect/latest/macos/${arch}/release/${tool}.zip`,
      sha256Url: "",
      name: `${tool}.zip`,
      kind: "zip" as const,
    }));
  }
  const base = "https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/";
  const name = WIN ? `ffmpeg-master-latest-${arm ? "winarm64" : "win64"}-gpl-shared.zip` : `ffmpeg-master-latest-${arm ? "linuxarm64" : "linux64"}-gpl.tar.xz`;
  return [{ url: base + name, sha256Url: base + "checksums.sha256", name, kind: WIN ? "zip" : "tar.xz" }];
}

async function fetchText(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal, redirect: "follow" });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  return await res.text();
}

/** Downloads one file while counting bytes and hashing it; stalls longer than 45 s fail. */
async function download(url: string, file: string, signal: AbortSignal, onBytes: (n: number, total: number) => void): Promise<{ sha256: string; finalUrl: string }> {
  const stall = new AbortController();
  const both = AbortSignal.any([signal, stall.signal]);
  let timer = setTimeout(() => stall.abort(), 45_000);
  try {
    const res = await fetch(url, { signal: both, redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
    const total = Number(res.headers.get("content-length") ?? 0);
    const hash = createHash("sha256");
    const out = createWriteStream(file);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(), 45_000);
      hash.update(value);
      if (!out.write(value)) await new Promise((r) => out.once("drain", r));
      onBytes(value.byteLength, total);
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
    return { sha256: hash.digest("hex"), finalUrl: res.url };
  } catch (error) {
    if (stall.signal.aborted && !signal.aborted) throw new Error("The download stalled. Check your internet connection.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function unpack(archive: string, kind: Asset["kind"], into: string): Promise<void> {
  mkdirSync(into, { recursive: true });
  let r: { code: number | null; stderr: string };
  if (kind === "zip" && MAC) r = await run("/usr/bin/ditto", ["-x", "-k", archive, into]).done;
  else if (kind === "zip" && WIN) {
    const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    r = existsSync(tar) ? await run(tar, ["-xf", archive, "-C", into]).done : { code: 1, stderr: "" };
    if (r.code !== 0)
      r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${into.replace(/'/g, "''")}' -Force`]).done;
  } else r = await run("tar", ["-xJf", archive, "-C", into]).done;
  if (r.code !== 0) throw new Error(`Couldn't unpack ffmpeg: ${explain(r.stderr)}`);
}

/** Finds a folder under `root` that holds ffmpeg (and ffprobe). */
function findBin(root: string, depth = 0): string | null {
  if (existsSync(join(root, "ffmpeg" + EXE))) return root;
  if (depth > 3) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) {
    const hit = findBin(join(root, entry.name), depth + 1);
    if (hit) return hit;
  }
  return null;
}

async function installEngine(): Promise<void> {
  if (install.state === "downloading" || install.state === "verifying" || install.state === "unpacking") return;
  const abort = new AbortController();
  installAbort = abort;
  install = { state: "downloading", received: 0, total: 0 };
  const stage = join(DATA, `engine-${randomUUID().slice(0, 8)}.tmp`);
  try {
    mkdirSync(stage, { recursive: true });
    const list = assets();
    const totals = new Map<string, number>();
    let received = 0;
    const extract = join(stage, "x");
    for (const asset of list) {
      const archive = join(stage, asset.name);
      let expected = "";
      if (asset.sha256Url) {
        const sums = await fetchText(asset.sha256Url, abort.signal);
        expected = sums.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p[1]?.replace(/^\*/, "") === asset.name)?.[0] ?? "";
        if (!/^[0-9a-f]{64}$/i.test(expected)) throw new Error("Couldn't find ffmpeg's checksum.");
      }
      const got = await download(asset.url, archive, abort.signal, (n, total) => {
        totals.set(asset.name, total);
        received += n;
        install = { ...install, received, total: [...totals.values()].reduce((a, b) => a + b, 0) * (list.length / Math.max(1, totals.size)) };
      });
      if (!asset.sha256Url) {
        // Martin Riedl's macOS builds keep `<file>.sha256` beside the file the redirect lands on.
        const sums = await fetchText(`${got.finalUrl}.sha256`, abort.signal);
        expected = sums.trim().split(/\s+/)[0] ?? "";
        if (!/^[0-9a-f]{64}$/i.test(expected)) throw new Error("Couldn't find ffmpeg's checksum.");
      }
      install = { ...install, state: "verifying" };
      if (got.sha256.toLowerCase() !== expected.toLowerCase()) throw new Error("The ffmpeg download was damaged (its checksum didn't match). Try again.");
      install = { ...install, state: "unpacking" };
      await unpack(archive, asset.kind, extract);
      rmSync(archive, { force: true });
      install = { ...install, state: "downloading" };
    }
    install = { ...install, state: "unpacking" };
    const bin = findBin(extract);
    if (!bin || !existsSync(join(bin, "ffprobe" + EXE))) throw new Error("The ffmpeg download didn't contain ffmpeg.");
    const ready = join(stage, "bin");
    renameSync(bin, ready);
    for (const name of readdirSync(ready)) if (/^ffplay/i.test(name)) rmSync(join(ready, name), { force: true });
    if (!WIN) for (const tool of ["ffmpeg", "ffprobe"]) chmodSync(join(ready, tool), 0o755);
    const ok = await probeEngine(join(ready, "ffmpeg" + EXE), join(ready, "ffprobe" + EXE), "downloaded");
    if (!ok) throw new Error("The downloaded ffmpeg doesn't run on this computer.");
    rmSync(ENGINE_DIR, { recursive: true, force: true });
    mkdirSync(ENGINE_DIR, { recursive: true });
    renameSync(ready, join(ENGINE_DIR, "bin"));
    engine = null;
    await getEngine();
    install = { state: "idle", received: 0, total: 0 };
  } catch (error) {
    const message = abort.signal.aborted ? "Cancelled." : error instanceof Error ? error.message : String(error);
    install = { state: "failed", received: 0, total: 0, error: /fetch|network|ENOTFOUND|ECONN|socket|tls|certificate/i.test(message) ? `Couldn't download ffmpeg (${message}). Check your internet connection and try again.` : message };
  } finally {
    rmSync(stage, { recursive: true, force: true });
    if (installAbort === abort) installAbort = null;
  }
}

async function engineStatus() {
  const e = await getEngine();
  if (e) return { state: "ready", source: e.source, version: e.version };
  if (install.state === "idle") return { state: "missing" };
  return { state: install.state === "failed" ? "failed" : "installing", phase: install.state, received: install.received, total: install.total, error: install.error };
}

// ───────────────────────── reading a file ─────────────────────────

const HOP = 0.01; // seconds per level window
const RATE = 16_000;
const SAMPLES = RATE * HOP;

type Info = {
  path: string;
  name: string;
  size: number;
  duration: number;
  video: { index: number; width: number; height: number; fps: number; codec: string } | null;
  audio: { index: number; codec: string; rate: number; channels: number } | null;
};

type Analysis = {
  id: string;
  key: string;
  info: Info;
  state: "running" | "done" | "failed" | "cancelled";
  progress: number;
  error?: string;
  levels: Float32Array; // dB per HOP
  count: number;
  auto: number;
  bins: number[];
  proc: Run | null;
};

const analyses = new Map<string, Analysis>();

const rateOf = (s: string | undefined): number => {
  if (!s) return 0;
  const [a, b] = s.split("/").map(Number);
  return b ? a! / b : a || 0;
};

async function probe(e: Engine, path: string): Promise<Info> {
  const st = statSync(path);
  if (!st.isFile()) throw new Error("That isn't a file.");
  const r = await output(e.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]);
  if (r.code !== 0) throw new Error(explain(r.stderr));
  const j = JSON.parse(r.stdout || "{}") as { format?: { duration?: string }; streams?: Array<Record<string, any>> };
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1 && !/^(mjpeg|png|bmp|gif)$/.test(String(s.codec_name)) );
  const a = streams.find((s) => s.codec_type === "audio");
  const durations = [Number(j.format?.duration), ...streams.map((s) => Number(s.duration))].filter((d) => Number.isFinite(d) && d > 0);
  const fps = v ? rateOf(v.avg_frame_rate) || rateOf(v.r_frame_rate) : 0;
  return {
    path,
    name: basename(path),
    size: st.size,
    duration: Number(j.format?.duration) > 0 ? Number(j.format!.duration) : Math.max(0, ...durations),
    video: v ? { index: Number(v.index), width: Number(v.width) || 0, height: Number(v.height) || 0, fps: fps > 0 && fps < 1000 ? fps : 30, codec: String(v.codec_name) } : null,
    audio: a ? { index: Number(a.index), codec: String(a.codec_name), rate: Number(a.sample_rate) || 48_000, channels: Number(a.channels) || 2 } : null,
  };
}

/** Otsu's split of the level histogram (quiet vs loud), kept to a sensible range. */
function autoThreshold(levels: Float32Array, count: number): number {
  if (count === 0) return -40;
  const hist = new Array(81).fill(0);
  for (let i = 0; i < count; i++) hist[Math.max(0, Math.min(80, Math.round(-levels[i]!)))]++;
  // index k is -k dB
  let sum = 0;
  for (let k = 0; k <= 80; k++) sum += -k * hist[k];
  // A clean recording has an empty valley between pauses and speech, where every split scores the
  // same: take the middle of the best-scoring run, not its quiet edge.
  let wB = 0, sumB = 0, best = -1, lo = 40, hi = 40;
  for (let k = 80; k >= 0; k--) {
    wB += hist[k];
    if (!wB) continue;
    const wF = count - wB;
    if (!wF) break;
    sumB += -k * hist[k];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best * (1 + 1e-9)) {
      best = between;
      lo = hi = k;
    } else if (between >= best * (1 - 1e-6)) hi = k;
  }
  const at = -(lo + hi) / 2;
  // Lean toward the quiet side: soft words and breaths stay.
  return Math.round(Math.max(-55, Math.min(-20, at - 3)));
}

function makeBins(levels: Float32Array, count: number, n = 1200): number[] {
  const bins: number[] = [];
  if (!count) return bins;
  const size = count / n;
  for (let b = 0; b < n; b++) {
    const from = Math.floor(b * size), to = Math.max(from + 1, Math.floor((b + 1) * size));
    let max = -100;
    for (let i = from; i < to && i < count; i++) if (levels[i]! > max) max = levels[i]!;
    bins.push(Math.round(max * 10) / 10);
  }
  return bins;
}

async function startAnalysis(path: string): Promise<Analysis> {
  const e = await getEngine();
  if (!e) throw new Error("ffmpeg isn't ready yet.");
  const st = statSync(path);
  const key = `${path}|${st.size}|${st.mtimeMs}`;
  for (const a of analyses.values()) {
    if (a.key === key && a.state === "done") return a;
    if (a.state === "running") { a.state = "cancelled"; stop(a.proc); }
  }
  for (const [id, a] of analyses) if (a.state !== "running" && a.key !== key) analyses.delete(id);
  const info = await probe(e, path);
  if (!info.audio) throw new Error(info.video ? "This video has no sound, so there are no pauses to find." : "This file has no sound to work with.");
  const a: Analysis = { id: randomUUID(), key, info, state: "running", progress: 0, levels: new Float32Array(Math.max(1024, Math.ceil(info.duration / HOP) + 64)), count: 0, auto: -40, bins: [], proc: null };
  analyses.set(a.id, a);
  let acc = 0, peakN = 0;
  let carry: Buffer | null = null;
  const push = (db: number) => {
    if (a.count >= a.levels.length) {
      const grown = new Float32Array(a.levels.length * 2);
      grown.set(a.levels);
      a.levels = grown;
    }
    a.levels[a.count++] = db;
  };
  const proc = run(e.ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", "-i", path, "-map", `0:${info.audio.index}`, "-vn", "-sn", "-dn", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-acodec", "pcm_s16le", "-"], {
    onStdout: (chunk) => {
      let buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      carry = usable < buf.length ? buf.subarray(usable) : null;
      for (let o = 0; o < usable; o += 2) {
        const s = buf.readInt16LE(o) / 32768;
        acc += s * s;
        if (++peakN === SAMPLES) {
          push(acc > 0 ? Math.max(-100, 10 * Math.log10(acc / SAMPLES)) : -100);
          acc = 0;
          peakN = 0;
        }
      }
      if (info.duration > 0) a.progress = Math.min(0.99, (a.count * HOP) / info.duration);
    },
  });
  a.proc = proc;
  proc.done.then(({ code, stderr }) => {
    a.proc = null;
    if (a.state === "cancelled") return;
    if (peakN > SAMPLES / 4) push(acc > 0 ? Math.max(-100, 10 * Math.log10(acc / peakN)) : -100);
    if (code !== 0 && a.count === 0) {
      a.state = "failed";
      a.error = explain(stderr);
      return;
    }
    if (a.count === 0) {
      a.state = "failed";
      a.error = "This file has no sound to work with.";
      return;
    }
    a.info.duration = a.count * HOP > 0 ? Math.max(a.count * HOP, 0) : a.info.duration;
    if (a.info.video && a.info.duration > 0) {
      // Keep the probe's (container) duration when it is close: the video may run a hair longer.
      a.info.duration = a.count * HOP;
    }
    a.auto = autoThreshold(a.levels, a.count);
    a.bins = makeBins(a.levels, a.count);
    a.progress = 1;
    a.state = "done";
  });
  return a;
}

// ───────────────────────── the plan ─────────────────────────

type Params = { threshold: number; minSilence: number; padding: number };
type Plan = { keep: [number, number][]; cuts: [number, number][]; duration: number; kept: number; removed: number };

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
const paramsOf = (b: any): Params => ({ threshold: num(b?.threshold, -90, 0, -40), minSilence: num(b?.minSilence, 0.05, 30, 0.5), padding: num(b?.padding, 0, 5, 0.15) });

function plan(a: Analysis, p: Params): Plan {
  const duration = a.count * HOP;
  const fps = a.info.video?.fps ?? 0;
  const snap = (t: number) => (fps > 0 ? Math.round(t * fps) / fps : Math.round(t * 1000) / 1000);
  const minRun = Math.max(1, Math.round(p.minSilence / HOP));
  const cuts: [number, number][] = [];
  let i = 0;
  while (i < a.count) {
    if (a.levels[i]! >= p.threshold) { i++; continue; }
    let j = i;
    while (j < a.count && a.levels[j]! < p.threshold) j++;
    if (j - i >= minRun) {
      const s = i === 0 ? 0 : i * HOP + p.padding;
      const e = j >= a.count ? duration : j * HOP - p.padding;
      const cs = snap(s), ce = j >= a.count ? duration : snap(e);
      if (ce - cs >= Math.max(0.05, fps > 0 ? 1 / fps : 0)) cuts.push([cs, ce]);
    }
    i = j;
  }
  const keep: [number, number][] = [];
  let at = 0;
  for (const [s, e] of cuts) {
    if (s - at > 1e-6) keep.push([at, s]);
    at = e;
  }
  if (duration - at > 1e-6) keep.push([at, duration]);
  // A sliver of a few frames between two cuts is a click, not speech: drop it.
  const minKeep = Math.max(0.04, fps > 0 ? 2 / fps : 0);
  const kept0 = keep.filter(([s, e]) => e - s >= minKeep || (keep.length === 1));
  const kept = kept0.reduce((n, [s, e]) => n + (e - s), 0);
  const cutsOut: [number, number][] = [];
  at = 0;
  for (const [s, e] of kept0) {
    if (s - at > 1e-6) cutsOut.push([at, s]);
    at = e;
  }
  if (duration - at > 1e-6) cutsOut.push([at, duration]);
  return { keep: kept0, cuts: cutsOut, duration, kept, removed: duration - kept };
}

// ───────────────────────── export ─────────────────────────

type Target = { ext: string; vcodec: string[]; acodec: string[]; chunkAudio: string; container: string[] };

function targetFor(info: Info): Target {
  const ext = extname(info.path).slice(1).toLowerCase();
  const x264 = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"];
  const aac = ["-c:a", "aac", "-b:a", info.audio && info.audio.channels > 2 ? "384k" : "192k"];
  if (info.video) {
    if (ext === "webm") return { ext, vcodec: ["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-pix_fmt", "yuv420p"], acodec: ["-c:a", "libopus", "-b:a", "128k"], chunkAudio: "pcm_s16le", container: [] };
    if (ext === "mkv") return { ext, vcodec: x264, acodec: aac, chunkAudio: "pcm_s16le", container: [] };
    const mp4 = ["mp4", "m4v", "mov"].includes(ext) ? ext : "mp4";
    return { ext: mp4, vcodec: x264, acodec: aac, chunkAudio: "pcm_s16le", container: ["-movflags", "+faststart"] };
  }
  const pcm = info.audio?.codec.startsWith("pcm_") ? info.audio.codec.replace(/be$/, "le") : "pcm_s16le";
  switch (ext) {
    case "wav": return { ext, vcodec: [], acodec: ["-c:a", /^pcm_(s16le|s24le|s32le|f32le|f64le|u8)$/.test(pcm) ? pcm : "pcm_s16le"], chunkAudio: "pcm_f32le", container: [] };
    case "flac": return { ext, vcodec: [], acodec: ["-c:a", "flac"], chunkAudio: "pcm_f32le", container: [] };
    case "m4a": case "mp4": case "aac": case "m4b": return { ext: ext === "aac" ? "m4a" : ext, vcodec: [], acodec: aac, chunkAudio: "pcm_f32le", container: ["-movflags", "+faststart"] };
    case "ogg": case "oga": return { ext, vcodec: [], acodec: ["-c:a", "libvorbis", "-q:a", "6"], chunkAudio: "pcm_f32le", container: [] };
    case "opus": return { ext, vcodec: [], acodec: ["-c:a", "libopus", "-b:a", "128k"], chunkAudio: "pcm_f32le", container: [] };
    case "aif": case "aiff": return { ext, vcodec: [], acodec: ["-c:a", "pcm_s16be"], chunkAudio: "pcm_f32le", container: [] };
    default: return { ext: "mp3", vcodec: [], acodec: ["-c:a", "libmp3lame", "-q:a", "2"], chunkAudio: "pcm_f32le", container: [] };
  }
}

function freeName(dir: string, stem: string, ext: string): string {
  for (let n = 1; n < 1000; n++) {
    const name = `${stem} (cut${n > 1 ? ` ${n}` : ""}).${ext}`;
    if (!existsSync(join(dir, name)) && !existsSync(join(dir, `${name.slice(0, -(ext.length + 1))}.partial.${ext}`))) return join(dir, name);
  }
  return join(dir, `${stem} (cut ${Date.now()}).${ext}`);
}

type Export = {
  id: string;
  state: "running" | "done" | "failed" | "cancelled";
  progress: number;
  output: string;
  planned: number;
  segments: number;
  error?: string;
  code?: string;
  proc: Run | null;
  started: number;
};
let current: Export | null = null;

// Half-written outputs, recorded so a helper stopped mid-export (the App closed) clears them next time.
const PARTIALS = join(DATA, "partials.json");
const readPartials = (): string[] => {
  try {
    const list = JSON.parse(readFileSync(PARTIALS, "utf8"));
    return Array.isArray(list) ? list.filter((p) => typeof p === "string" && p.includes(".partial.")) : [];
  } catch {
    return [];
  }
};
const notePartial = (path: string, on: boolean) => {
  const list = readPartials().filter((p) => p !== path);
  if (on) list.push(path);
  try {
    writeFileSync(PARTIALS, JSON.stringify(list));
  } catch {}
};

async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (error: any) {
      // A virus scanner or indexer can hold a new file for a moment on Windows.
      if (i >= 20 || !["EBUSY", "EPERM", "EACCES"].includes(error?.code)) throw error;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** The filter graph that cuts [segments] (seconds from t=0 of this input) and joins them. */
function graph(info: Info, segs: [number, number][]): string {
  const n = segs.length;
  const fps = info.video?.fps ?? 0;
  const half = fps > 0 ? 0.5 / fps : 0;
  const f = (t: number) => Math.max(0, t).toFixed(6);
  const lines: string[] = [];
  const v = info.video ? `0:${info.video.index}` : null;
  const a = `0:${info.audio!.index}`;
  if (v) lines.push(n > 1 ? `[${v}]split=${n}${segs.map((_, i) => `[v${i}]`).join("")}` : `[${v}]null[v0]`);
  lines.push(n > 1 ? `[${a}]asplit=${n}${segs.map((_, i) => `[a${i}]`).join("")}` : `[${a}]anull[a0]`);
  segs.forEach(([s, e], i) => {
    if (v) lines.push(`[v${i}]trim=start=${f(s - half)}:end=${f(e - half)},setpts=PTS-STARTPTS[vt${i}]`);
    lines.push(`[a${i}]atrim=start=${f(s)}:end=${f(e)},asetpts=PTS-STARTPTS[at${i}]`);
  });
  const pads = segs.map((_, i) => (v ? `[vt${i}][at${i}]` : `[at${i}]`)).join("");
  if (v) {
    lines.push(`${pads}concat=n=${n}:v=1:a=1[vc][ac]`);
    // yuv420p needs even sides; a no-op for the usual sizes.
    lines.push(`[vc]scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[vout]`);
  } else lines.push(`${pads}concat=n=${n}:v=0:a=1[ac]`);
  return lines.join(";\n");
}

async function ffmpegRun(job: Export, e: Engine, args: string[], span: [number, number], length: number): Promise<void> {
  if (job.state !== "running") throw new Error("cancelled");
  let buf = "";
  const proc = run(e.ffmpeg, ["-hide_banner", "-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats", ...args], {
    onStdout: (d) => {
      buf += d.toString("utf8");
      const m = [...buf.matchAll(/out_time_us=(\d+)/g)].pop();
      if (m && length > 0) job.progress = span[0] + (span[1] - span[0]) * Math.min(1, Number(m[1]) / 1e6 / length);
      if (buf.length > 8192) buf = buf.slice(-1024);
    },
  });
  job.proc = proc;
  const { code, stderr } = await proc.done;
  job.proc = null;
  if (job.state !== "running") throw new Error("cancelled");
  if (code !== 0) throw new Error(explain(stderr));
}

async function runExport(job: Export, e: Engine, a: Analysis, p: Plan, partial: string, target: Target): Promise<void> {
  const info = a.info;
  const work = join(WORK_DIR, job.id);
  mkdirSync(work, { recursive: true });
  const graphArg = (file: string) => (e.concatScript === "slash" ? ["-/filter_complex", file] : ["-filter_complex_script", file]);
  const maps = (withVideo: boolean) => [...(withVideo ? ["-map", "[vout]"] : []), "-map", "[ac]"];
  const meta = ["-map_metadata", "0", "-map_chapters", "-1", "-sn", "-dn"];
  try {
    const CHUNK = 40;
    const segs = p.keep;
    if (segs.length <= CHUNK) {
      const g = join(work, "graph.txt");
      writeFileSync(g, graph(info, segs));
      await ffmpegRun(job, e, ["-i", info.path, ...graphArg(g), ...maps(!!info.video), ...meta, ...target.vcodec, ...target.acodec, ...target.container, partial], [0, 0.99], p.kept);
    } else {
      // Many cuts: render in pieces (each seeking to its own start) and join them without re-encoding
      // the picture; the sound is kept as PCM until the join so it stays gapless.
      const pieces: string[] = [];
      const count = Math.ceil(segs.length / CHUNK);
      let doneSec = 0;
      for (let c = 0; c < count; c++) {
        const part = segs.slice(c * CHUNK, (c + 1) * CHUNK);
        const from = Math.max(0, part[0]![0] - 1);
        const to = part[part.length - 1]![1] + 0.5;
        const rel = part.map(([s, e2]) => [s - from, e2 - from] as [number, number]);
        const g = join(work, `graph-${c}.txt`);
        writeFileSync(g, graph(info, rel));
        const piece = `piece-${String(c).padStart(4, "0")}.mkv`;
        const len = part.reduce((n, [s, e2]) => n + (e2 - s), 0);
        const span: [number, number] = [(doneSec / p.kept) * 0.95, ((doneSec + len) / p.kept) * 0.95];
        await ffmpegRun(job, e, ["-ss", from.toFixed(6), "-t", (to - from).toFixed(6), "-i", info.path, ...graphArg(g), ...maps(!!info.video), ...meta, ...target.vcodec, "-c:a", target.chunkAudio, join(work, piece)], span, len);
        pieces.push(piece);
        doneSec += len;
      }
      writeFileSync(join(work, "list.txt"), pieces.map((x) => `file '${x}'`).join("\n") + "\n");
      await ffmpegRun(job, e, ["-f", "concat", "-safe", "0", "-i", join(work, "list.txt"), "-i", info.path, "-map", "0", "-map_metadata", "1", "-map_chapters", "-1", ...(info.video ? ["-c:v", "copy"] : []), ...target.acodec, ...target.container, partial], [0.95, 0.995], p.kept);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function startExport(body: any): Promise<Export> {
  const e = await getEngine();
  if (!e) throw Object.assign(new Error("ffmpeg isn't ready yet."), { code: "engine" });
  const a = analyses.get(String(body?.id));
  if (!a || a.state !== "done") throw Object.assign(new Error("Pick the file again: its analysis is gone."), { code: "stale" });
  if (current?.state === "running") throw new Error("An export is already running.");
  const p = plan(a, paramsOf(body));
  if (!p.keep.length) throw new Error("Everything would be cut. Lower the silence level.");
  if (!existsSync(a.info.path)) throw new Error("The file isn't there any more. Was it moved or renamed?");
  const target = targetFor(a.info);
  const dir = typeof body?.folder === "string" && body.folder ? body.folder : dirname(a.info.path);
  const stem = basename(a.info.path, extname(a.info.path));
  const final = freeName(dir, stem, target.ext);
  const partial = `${final.slice(0, -(target.ext.length + 1))}.partial.${target.ext}`;
  try {
    closeSync(openSync(partial, "wx"));
  } catch (error: any) {
    const code = error?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") throw Object.assign(new Error(`Stella can't save in ${dir}.`), { code: "readonly" });
    if (code === "ENOSPC") throw new Error("The disk is full. Free some space and try again.");
    throw new Error(`Couldn't save next to the original: ${error?.message ?? error}`);
  }
  const job: Export = { id: randomUUID(), state: "running", progress: 0, output: final, planned: p.kept, segments: p.keep.length, proc: null, started: Date.now() };
  current = job;
  activePartial = partial;
  notePartial(partial, true);
  void (async () => {
    try {
      await runExport(job, e, a, p, partial, target);
      if (job.state !== "running") throw new Error("cancelled");
      let out = final;
      if (existsSync(out)) out = freeName(dir, stem, target.ext);
      await renameRetry(partial, out);
      job.output = out;
      job.progress = 1;
      job.state = "done";
    } catch (error) {
      rmSync(partial, { force: true });
      if (job.state === "running") {
        job.state = "failed";
        job.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      notePartial(partial, false);
      if (activePartial === partial) activePartial = null;
    }
  })();
  return job;
}

// ───────────────────────── cut lists ─────────────────────────

const tc = (t: number, fps: number) => {
  const f = Math.round(fps) || 25;
  const total = Math.round(t * f);
  const fr = total % f, s = Math.floor(total / f) % 60, m = Math.floor(total / f / 60) % 60, h = Math.floor(total / f / 3600);
  return [h, m, s, fr].map((x) => String(x).padStart(2, "0")).join(":");
};
const clock = (t: number) => {
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
};

function cutList(a: Analysis, p: Plan, format: "edl" | "txt"): string {
  const fps = a.info.video?.fps ?? 25;
  if (format === "edl") {
    const out = [`TITLE: ${basename(a.info.path, extname(a.info.path))} (cut)`, "FCM: NON-DROP FRAME", ""];
    let rec = 0;
    p.keep.forEach(([s, e], i) => {
      out.push(`${String(i + 1).padStart(3, "0")}  AX       ${a.info.video ? "AA/V " : "AA   "} C        ${tc(s, fps)} ${tc(e, fps)} ${tc(rec, fps)} ${tc(rec + e - s, fps)}`);
      out.push(`* FROM CLIP NAME: ${a.info.name}`, "");
      rec += e - s;
    });
    return out.join("\r\n");
  }
  const out = [`${a.info.name}: keeps ${clock(p.kept)} of ${clock(p.duration)} (${p.keep.length} parts, removes ${clock(p.removed)})`, "", "Keep (start - end)"];
  for (const [s, e] of p.keep) out.push(`${clock(s)} - ${clock(e)}`);
  out.push("", "Cut (start - end)");
  for (const [s, e] of p.cuts) out.push(`${clock(s)} - ${clock(e)}`);
  return out.join("\r\n") + "\r\n";
}

// ───────────────────────── showing results ─────────────────────────

function reveal(path: string, open: boolean) {
  if (!existsSync(path)) throw new Error("The file isn't there any more.");
  if (WIN) {
    spawn("explorer.exe", [open ? `"${path}"` : `/select,"${path}"`], { windowsHide: false, windowsVerbatimArguments: true, detached: true, stdio: "ignore" }).unref();
  } else if (MAC) {
    spawn("open", open ? [path] : ["-R", path], { detached: true, stdio: "ignore" }).unref();
  } else {
    const target = open ? path : dirname(path);
    if (!open) {
      const uri = "file://" + path.split("/").map(encodeURIComponent).join("/");
      const g = spawn("gdbus", ["call", "--session", "--dest", "org.freedesktop.FileManager1", "--object-path", "/org/freedesktop/FileManager1", "--method", "org.freedesktop.FileManager1.ShowItems", `['${uri}']`, ""], { stdio: "ignore" });
      g.once("error", () => spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).unref());
      g.once("close", (code) => { if (code !== 0) spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).once("error", () => {}).unref(); });
      return;
    }
    spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).once("error", () => {}).unref();
  }
}

// ───────────────────────── HTTP ─────────────────────────

const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (error: unknown, status = 400) => json({ ok: false, error: error instanceof Error ? error.message : String(error), code: (error as any)?.code ?? null }, status);

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT) || 0,
  idleTimeout: 120,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    try {
      switch (url.pathname) {
        case "/health":
          return json({ ok: true });
        case "/engine":
          return json({ ok: true, ...(await engineStatus()) });
        case "/engine/install":
          if (!(await getEngine())) void installEngine();
          return json({ ok: true, ...(await engineStatus()) });
        case "/engine/cancel":
          installAbort?.abort();
          return json({ ok: true });
        case "/analyze": {
          if (req.method === "POST") {
            const path = String((body as any)?.path ?? "");
            if (!path || !existsSync(path)) return fail(new Error("The file isn't there any more. Was it moved or renamed?"));
            const a = await startAnalysis(path);
            return json({ ok: true, id: a.id });
          }
          const a = analyses.get(url.searchParams.get("id") ?? "");
          if (!a) return fail(Object.assign(new Error("Pick the file again."), { code: "stale" }), 404);
          const { info } = a;
          return json({
            ok: true,
            state: a.state,
            progress: a.progress,
            error: a.error,
            ...(a.state === "done" ? { info: { name: info.name, path: info.path, size: info.size, duration: a.count * HOP, video: info.video, audio: info.audio, ext: targetFor(info).ext }, auto: a.auto, bins: a.bins } : {}),
          });
        }
        case "/analyze/cancel": {
          for (const a of analyses.values()) if (a.state === "running") { a.state = "cancelled"; stop(a.proc); }
          return json({ ok: true });
        }
        case "/plan": {
          const a = analyses.get(String((body as any)?.id));
          if (!a || a.state !== "done") return fail(Object.assign(new Error("Pick the file again."), { code: "stale" }), 404);
          const p = plan(a, paramsOf(body));
          return json({ ok: true, ...p, count: p.cuts.length });
        }
        case "/export": {
          if (req.method === "POST") {
            const job = await startExport(body);
            return json({ ok: true, id: job.id, output: job.output });
          }
          const job = current && current.id === url.searchParams.get("id") ? current : null;
          if (!job) return fail(new Error("That export is gone."), 404);
          return json({ ok: true, state: job.state, progress: job.progress, output: job.output, name: basename(job.output), planned: job.planned, segments: job.segments, error: job.error, elapsed: (Date.now() - job.started) / 1000 });
        }
        case "/export/cancel": {
          if (current?.state === "running") {
            current.state = "cancelled";
            stop(current.proc);
          }
          return json({ ok: true });
        }
        case "/cutlist": {
          const a = analyses.get(String((body as any)?.id));
          if (!a || a.state !== "done") return fail(Object.assign(new Error("Pick the file again."), { code: "stale" }), 404);
          const format = (body as any)?.format === "edl" ? "edl" : "txt";
          const p = plan(a, paramsOf(body));
          const dir = typeof (body as any)?.folder === "string" && (body as any).folder ? (body as any).folder : dirname(a.info.path);
          const stem = basename(a.info.path, extname(a.info.path));
          let file = join(dir, `${stem} cut list.${format}`);
          for (let n = 2; existsSync(file); n++) file = join(dir, `${stem} cut list ${n}.${format}`);
          try {
            writeFileSync(file, cutList(a, p, format), { flag: "wx" });
          } catch (error: any) {
            if (["EACCES", "EPERM", "EROFS"].includes(error?.code)) throw Object.assign(new Error(`Stella can't save in ${dir}.`), { code: "readonly" });
            throw error;
          }
          return json({ ok: true, path: file, name: basename(file) });
        }
        case "/reveal":
        case "/open":
          reveal(String((body as any)?.path ?? ""), url.pathname === "/open");
          return json({ ok: true });
        default:
          return fail(new Error("unknown"), 404);
      }
    } catch (error) {
      return fail(error);
    }
  },
});

// Leftovers from an earlier run that stopped mid-way.
rmSync(WORK_DIR, { recursive: true, force: true });
for (const partial of readPartials()) rmSync(partial, { force: true });
try {
  writeFileSync(PARTIALS, "[]");
} catch {}

// Stopped (the App closed): end ffmpeg and clear what it was writing.
let activePartial: string | null = null;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => {
    if (current?.state === "running") {
      current.state = "cancelled";
      stop(current.proc);
    }
    if (activePartial) {
      rmSync(activePartial, { force: true });
      notePartial(activePartial, false);
    }
    process.exit(0);
  });
for (const name of existsSync(DATA) ? readdirSync(DATA) : []) if (/^engine-.*\.tmp$/.test(name)) rmSync(join(DATA, name), { recursive: true, force: true });
console.log("silence cutter helper ready");