// YouTube Playlist Downloader: the local helper behind the App. It runs on 127.0.0.1 while the App is open.
// It gets yt-dlp (and ffmpeg when a job needs it) from their official GitHub releases on first use, checks each
// download against the release's published SHA-256 sums, keeps them in this App's own data folder, and runs them.
// Nothing here deletes the user's files: temporary parts live in this App's data folder until a file is finished.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const DATA = process.env.STELLA_HELPER_DATA || process.cwd();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const BIN = path.join(DATA, "bin");
const TMP = path.join(DATA, "tmp");
const CACHE = path.join(DATA, "cache");
const META_FILE = path.join(DATA, "tools.json");
const MANIFEST_FILE = path.join(DATA, "downloaded.json");
const YTDLP = path.join(BIN, WIN ? "yt-dlp.exe" : "yt-dlp");
const FFDIR = path.join(BIN, "ffmpeg");
const exe = (name: string) => (WIN ? `${name}.exe` : name);
const DAY = 24 * 60 * 60 * 1000;
const UPDATE_CHECK_MS = DAY;
const UPDATE_FORCE_MS = 14 * DAY;

for (const dir of [DATA, BIN, CACHE]) fs.mkdirSync(dir, { recursive: true });
// Parts a closed App left behind are ours, never the user's files.
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {}
fs.mkdirSync(TMP, { recursive: true });

// ---------- small utilities ----------

type Json = Record<string, any>;
const readJson = (file: string, fallback: Json): Json => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
const writeJson = (file: string, value: unknown) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
};
const meta: Json = readJson(META_FILE, {});
const saveMeta = () => {
  try {
    writeJson(META_FILE, meta);
  } catch {}
};
const manifest: Json = readJson(MANIFEST_FILE, {});
let manifestTimer: ReturnType<typeof setTimeout> | null = null;
const saveManifest = () => {
  if (manifestTimer) return;
  manifestTimer = setTimeout(() => {
    manifestTimer = null;
    try {
      writeJson(MANIFEST_FILE, manifest);
    } catch {}
  }, 300);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A small log in this App's data folder, for working out what went wrong on someone's computer.
const LOG_FILE = path.join(DATA, "helper.log");
try {
  if (fs.statSync(LOG_FILE).size > 256 * 1024)
    fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
} catch {}
const logLine = (...parts: unknown[]) => {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : p instanceof Error ? p.message : JSON.stringify(p))).join(" ")}`;
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {}
  console.error(line);
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs a short command and resolves its output (never throws). */
function run(
  cmd: string,
  args: string[],
  opts: { timeout?: number; env?: Json; cwd?: string } = {},
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: -1, out: "", err: errText(e) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, opts.timeout ?? 60_000);
    child.stdout?.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("error", (e) => {
      err += errText(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

/** Stops a child and everything it started. */
function stopTree(child: ChildProcess | null) {
  if (!child?.pid || child.exitCode !== null) return;
  if (WIN) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    });
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  const pid = child.pid;
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }, 2500);
}

/** Downloads `url` to `dest` while reporting bytes; resolves the file's SHA-256. */
async function download(
  url: string,
  dest: string,
  onProgress: (got: number, total: number | null) => void,
  signal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  let idle: ReturnType<typeof setTimeout> | null = null;
  const touch = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => controller.abort(), 45_000);
  };
  touch();
  const part = `${dest}.part`;
  let fd: number | null = null;
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "Stella-YouTube-Playlist-Downloader" },
    });
    if (!res.ok || !res.body)
      throw new Error(`the server answered ${res.status}`);
    const total = Number(res.headers.get("content-length")) || null;
    const hash = createHash("sha256");
    fd = fs.openSync(part, "w");
    let got = 0;
    let last = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      hash.update(value);
      fs.writeSync(fd, value);
      got += value.byteLength;
      const now = Date.now();
      if (now - last > 150) {
        last = now;
        onProgress(got, total);
      }
    }
    onProgress(got, total);
    fs.closeSync(fd);
    fd = null;
    if (total && got !== total) throw new Error("the download was cut short");
    fs.renameSync(part, dest);
    return hash.digest("hex");
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.rmSync(part, { force: true });
    } catch {}
    if (controller.signal.aborted && !signal?.aborted)
      throw new Error("the download stalled");
    throw e;
  } finally {
    if (idle) clearTimeout(idle);
    signal?.removeEventListener("abort", abort);
  }
}

async function fetchText(url: string, timeout = 20_000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "Stella-YouTube-Playlist-Downloader" },
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

const parseSums = (text: string): Map<string, string> => {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) sums.set(m[2].trim(), m[1].toLowerCase());
  }
  return sums;
};

const networkWords = (e: unknown) => {
  const msg = errText(e);
  if (
    /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Unable to connect|network|fetch failed|stalled|socket/i.test(
      msg,
    )
  )
    return "Couldn't connect. Check your internet connection, then try again.";
  if (/ENOSPC/i.test(msg)) return "The disk is full.";
  if (/EACCES|EPERM/i.test(msg))
    return "Stella isn't allowed to write to its own folder.";
  return msg.charAt(0).toUpperCase() + msg.slice(1);
};

// ---------- tools ----------

type Tool = {
  state: "missing" | "getting" | "ready" | "error";
  phase?: "download" | "check" | "unpack";
  got?: number;
  total?: number | null;
  version?: string;
  error?: string;
  source?: "system" | "own";
  path?: string;
  /** No converter on this computer, and the person chose to go on without one. */
  skipped?: boolean;
};

const tools: { ytdlp: Tool; ffmpeg: Tool } = {
  ytdlp: { state: "missing" },
  ffmpeg: { state: "missing" },
};
let stateVersion = 1;
const bump = () => {
  stateVersion += 1;
};

function ytdlpAsset(): string {
  const arch = process.arch;
  if (WIN)
    return arch === "arm64"
      ? "yt-dlp_arm64.exe"
      : arch === "ia32"
        ? "yt-dlp_x86.exe"
        : "yt-dlp.exe";
  if (MAC) return "yt-dlp_macos";
  const musl =
    fs.existsSync("/etc/alpine-release") ||
    fs.readdirSync("/lib").some((f) => f.startsWith("ld-musl"));
  if (arch === "arm64")
    return musl ? "yt-dlp_musllinux_aarch64" : "yt-dlp_linux_aarch64";
  return musl ? "yt-dlp_musllinux" : "yt-dlp_linux";
}
const YTDLP_BASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";

let ytdlpPromise: Promise<void> | null = null;
let jobRunning = () => false;

async function versionOf(
  bin: string,
  args = ["--version"],
): Promise<string | null> {
  const r = await run(bin, args, { timeout: 90_000 });
  if (r.code !== 0) return null;
  return r.out.trim().split(/\r?\n/)[0] || null;
}

async function fetchYtdlp(asset: string, sums?: Map<string, string>) {
  const want = (
    sums ?? parseSums(await fetchText(YTDLP_BASE + "SHA2-256SUMS"))
  ).get(asset);
  if (!want) throw new Error(`the release has no checksum for ${asset}`);
  const fresh = `${YTDLP}.new`;
  tools.ytdlp = {
    ...tools.ytdlp,
    state: tools.ytdlp.state === "ready" ? "ready" : "getting",
    phase: "download",
    got: 0,
    total: null,
  };
  bump();
  const got = await download(YTDLP_BASE + asset, fresh, (g, t) => {
    if (tools.ytdlp.state !== "ready") {
      tools.ytdlp = { ...tools.ytdlp, got: g, total: t };
      bump();
    }
  });
  if (got !== want) {
    fs.rmSync(fresh, { force: true });
    throw new Error(
      "the downloaded file didn't match its published checksum, so it wasn't used",
    );
  }
  if (!WIN) fs.chmodSync(fresh, 0o755);
  if (MAC)
    await run("xattr", ["-d", "com.apple.quarantine", fresh], {
      timeout: 10_000,
    });
  if (tools.ytdlp.state !== "ready") {
    tools.ytdlp = { ...tools.ytdlp, phase: "check" };
    bump();
  }
  const version = await versionOf(fresh);
  if (!version) {
    fs.rmSync(fresh, { force: true });
    throw new Error(
      WIN
        ? "it didn't start. Your antivirus may have blocked it"
        : "it didn't start",
    );
  }
  fs.renameSync(fresh, YTDLP);
  meta.ytdlp = {
    asset,
    sha256: got,
    version,
    fetchedAt: Date.now(),
    checkedAt: Date.now(),
  };
  saveMeta();
  tools.ytdlp = { state: "ready", version, source: "own", path: YTDLP };
  bump();
}

/** Makes sure yt-dlp is here and current. A check for a newer release never blocks a working copy. */
function ensureYtdlp(force = false): Promise<void> {
  if (ytdlpPromise) return ytdlpPromise;
  ytdlpPromise = (async () => {
    const asset = ytdlpAsset();
    const have =
      fs.existsSync(YTDLP) && meta.ytdlp?.asset === asset && meta.ytdlp?.sha256;
    if (have) {
      tools.ytdlp = {
        state: "ready",
        version: meta.ytdlp.version,
        source: "own",
        path: YTDLP,
      };
      bump();
      const age = Date.now() - (meta.ytdlp.checkedAt ?? 0);
      if (!force && age < UPDATE_CHECK_MS) return;
      if (jobRunning()) return;
      try {
        const sums = parseSums(await fetchText(YTDLP_BASE + "SHA2-256SUMS"));
        const latest = sums.get(asset);
        if (latest && latest !== meta.ytdlp.sha256 && !jobRunning())
          await fetchYtdlp(asset, sums);
        else {
          meta.ytdlp.checkedAt = Date.now();
          saveMeta();
        }
      } catch (e) {
        // Offline or GitHub busy: keep the copy we have unless it is very old.
        const old = Date.now() - (meta.ytdlp.fetchedAt ?? 0) > UPDATE_FORCE_MS;
        logLine(
          `yt-dlp update check failed${old ? " (copy is over two weeks old)" : ""}: ${errText(e)}`,
        );
        tools.ytdlp = {
          state: "ready",
          version: meta.ytdlp.version,
          source: "own",
          path: YTDLP,
        };
        bump();
      }
      return;
    }
    tools.ytdlp = { state: "getting", phase: "download", got: 0, total: null };
    bump();
    try {
      await fetchYtdlp(asset);
    } catch (e) {
      logLine("couldn't get yt-dlp:", e);
      tools.ytdlp = { state: "error", error: networkWords(e) };
      bump();
      throw e;
    }
  })().finally(() => {
    ytdlpPromise = null;
  });
  ytdlpPromise.catch(() => {});
  return ytdlpPromise;
}

// ffmpeg: one already on this computer, else a static build fetched once.
function ffmpegAsset(): {
  url: string;
  sumsUrl?: string;
  name: string;
  kind: "zip" | "tar.xz";
  mac?: boolean;
} | null {
  const arch = process.arch;
  const base =
    "https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/";
  if (WIN) {
    const name =
      arch === "arm64"
        ? "ffmpeg-master-latest-winarm64-gpl-shared.zip"
        : arch === "ia32"
          ? "ffmpeg-master-latest-win32-gpl-shared.zip"
          : "ffmpeg-master-latest-win64-gpl-shared.zip";
    return {
      url: base + name,
      sumsUrl: base + "checksums.sha256",
      name,
      kind: "zip",
    };
  }
  if (MAC) {
    const a = arch === "arm64" ? "arm64" : "amd64";
    return {
      url: `https://ffmpeg.martin-riedl.de/redirect/latest/macos/${a}/release/ffmpeg.zip`,
      name: "ffmpeg.zip",
      kind: "zip",
      mac: true,
    };
  }
  if (arch === "arm64")
    return {
      url: base + "ffmpeg-master-latest-linuxarm64-gpl.tar.xz",
      sumsUrl: base + "checksums.sha256",
      name: "ffmpeg-master-latest-linuxarm64-gpl.tar.xz",
      kind: "tar.xz",
    };
  if (arch === "x64")
    return {
      url: base + "ffmpeg-master-latest-linux64-gpl.tar.xz",
      sumsUrl: base + "checksums.sha256",
      name: "ffmpeg-master-latest-linux64-gpl.tar.xz",
      kind: "tar.xz",
    };
  return null;
}

async function systemFfmpeg(): Promise<string | null> {
  // Proof runs only: pretend this computer has no ffmpeg, as most Windows PCs don't.
  if (
    process.env.YTPD_IGNORE_SYSTEM_FFMPEG === "1" ||
    fs.existsSync(path.join(DATA, ".ignore-system-ffmpeg"))
  )
    return null;
  const candidates: string[] = [];
  const onPath = Bun.which("ffmpeg");
  if (onPath) candidates.push(onPath);
  if (MAC)
    candidates.push(
      "/opt/homebrew/bin/ffmpeg",
      "/usr/local/bin/ffmpeg",
      "/opt/local/bin/ffmpeg",
    );
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    const v = await versionOf(c, ["-version"]);
    if (v) return c;
  }
  return null;
}

const findFile = (dir: string, name: string, depth = 4): string | null => {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries)
    if (e.isFile() && e.name.toLowerCase() === name.toLowerCase())
      return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries)
    if (e.isDirectory()) {
      const f = findFile(path.join(dir, e.name), name, depth - 1);
      if (f) return f;
    }
  return null;
};

async function unpack(archive: string, into: string, kind: "zip" | "tar.xz") {
  fs.mkdirSync(into, { recursive: true });
  let r;
  if (WIN) {
    // Windows 10 and 11 ship bsdtar, which reads zip files.
    const tar = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "tar.exe",
    );
    r = await run(
      fs.existsSync(tar) ? tar : "tar",
      ["-xf", archive, "-C", into],
      { timeout: 300_000 },
    );
    if (r.code !== 0) {
      const ps = `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${into.replace(/'/g, "''")}' -Force`;
      r = await run(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        { timeout: 600_000 },
      );
    }
  } else if (kind === "zip") {
    r = MAC
      ? await run("ditto", ["-x", "-k", archive, into], { timeout: 300_000 })
      : await run("unzip", ["-o", "-q", archive, "-d", into], {
          timeout: 300_000,
        });
  } else {
    r = await run("tar", ["-xJf", archive, "-C", into], { timeout: 300_000 });
  }
  if (r.code !== 0)
    throw new Error(
      `couldn't unpack it (${(r.err || r.out).trim().split(/\r?\n/).pop() || r.code})`,
    );
}

let ffmpegPromise: Promise<void> | null = null;

async function ffmpegReady(): Promise<boolean> {
  if (tools.ffmpeg.state === "ready") return true;
  const own = path.join(FFDIR, exe("ffmpeg"));
  if (fs.existsSync(own) && meta.ffmpeg?.sha256) {
    tools.ffmpeg = {
      state: "ready",
      source: "own",
      path: own,
      version: meta.ffmpeg.version,
    };
    bump();
    return true;
  }
  const sys = await systemFfmpeg();
  if (sys) {
    tools.ffmpeg = { state: "ready", source: "system", path: sys };
    bump();
    return true;
  }
  return false;
}

function ensureFfmpeg(): Promise<void> {
  if (ffmpegPromise) return ffmpegPromise;
  ffmpegPromise = (async () => {
    if (await ffmpegReady()) return;
    const asset = ffmpegAsset();
    if (!asset) {
      tools.ffmpeg = {
        state: "error",
        error: "There's no ready-made converter for this kind of computer.",
      };
      bump();
      throw new Error(tools.ffmpeg.error);
    }
    tools.ffmpeg = { state: "getting", phase: "download", got: 0, total: null };
    bump();
    const work = path.join(TMP, `ffmpeg-${Date.now()}`);
    fs.mkdirSync(work, { recursive: true });
    try {
      let url = asset.url;
      let want: string | undefined;
      if (asset.mac) {
        // Resolve the "latest" link to its build folder, whose .sha256 file sits beside the zip.
        const res = await fetch(url, { redirect: "manual" });
        const loc = res.headers.get("location");
        if (!loc)
          throw new Error(`the converter's site answered ${res.status}`);
        url = new URL(loc, url).toString();
        want = parseSums(await fetchText(`${url}.sha256`)).get("ffmpeg.zip");
      } else {
        want = parseSums(await fetchText(asset.sumsUrl!)).get(asset.name);
      }
      if (!want)
        throw new Error("the release has no checksum for the converter");
      const archive = path.join(work, asset.name);
      const got = await download(url, archive, (g, t) => {
        tools.ffmpeg = { ...tools.ffmpeg, got: g, total: t };
        bump();
      });
      if (got !== want)
        throw new Error(
          "the downloaded file didn't match its published checksum, so it wasn't used",
        );
      tools.ffmpeg = { ...tools.ffmpeg, phase: "unpack" };
      bump();
      const out = path.join(work, "x");
      await unpack(archive, out, asset.kind);
      const ff = findFile(out, exe("ffmpeg"));
      if (!ff) throw new Error("the converter wasn't in the download");
      const binDir = path.dirname(ff);
      const staged = `${FFDIR}.new`;
      fs.rmSync(staged, { recursive: true, force: true });
      fs.mkdirSync(staged, { recursive: true });
      // Windows "shared" builds need their DLLs beside ffmpeg.exe: take the whole bin folder.
      for (const f of fs.readdirSync(binDir)) {
        if (/^ffplay/i.test(f)) continue;
        fs.renameSync(path.join(binDir, f), path.join(staged, f));
      }
      if (asset.mac) {
        // ffprobe is optional; yt-dlp works with ffmpeg alone.
        try {
          const probeZip = path.join(work, "ffprobe.zip");
          const probeUrl = url.replace(/ffmpeg\.zip$/, "ffprobe.zip");
          const probeWant = parseSums(
            await fetchText(`${probeUrl}.sha256`),
          ).get("ffprobe.zip");
          const probeGot = await download(probeUrl, probeZip, () => {});
          if (probeWant && probeGot === probeWant) {
            await unpack(probeZip, path.join(work, "p"), "zip");
            const fp = findFile(path.join(work, "p"), "ffprobe");
            if (fp) fs.renameSync(fp, path.join(staged, "ffprobe"));
          }
        } catch {}
      }
      if (!WIN)
        for (const f of fs.readdirSync(staged))
          fs.chmodSync(path.join(staged, f), 0o755);
      if (MAC)
        await run("xattr", ["-dr", "com.apple.quarantine", staged], {
          timeout: 10_000,
        });
      tools.ffmpeg = { ...tools.ffmpeg, phase: "check" };
      bump();
      const version = await versionOf(path.join(staged, exe("ffmpeg")), [
        "-version",
      ]);
      if (!version)
        throw new Error(
          WIN
            ? "it didn't start. Your antivirus may have blocked it"
            : "it didn't start",
        );
      fs.rmSync(FFDIR, { recursive: true, force: true });
      fs.renameSync(staged, FFDIR);
      meta.ffmpeg = {
        asset: asset.name,
        sha256: got,
        version: version.replace(/^ffmpeg version\s+/i, "").split(" ")[0],
        fetchedAt: Date.now(),
      };
      saveMeta();
      tools.ffmpeg = {
        state: "ready",
        source: "own",
        path: path.join(FFDIR, exe("ffmpeg")),
        version: meta.ffmpeg.version,
      };
      bump();
    } catch (e) {
      logLine("couldn't get ffmpeg:", e);
      tools.ffmpeg = { state: "error", error: networkWords(e) };
      bump();
      throw e;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  })().finally(() => {
    ffmpegPromise = null;
  });
  ffmpegPromise.catch(() => {});
  return ffmpegPromise;
}

// ---------- where files go ----------

function downloadsDir(): string {
  const home = os.homedir();
  try {
    if (WIN) {
      const r = spawnSync(
        "reg",
        [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
          "/v",
          "{374DE290-123F-4565-9164-39C4925E467B}",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 5000 },
      );
      const m = r.stdout?.match(/REG_(?:EXPAND_)?SZ\s+(.+)\s*$/m);
      if (m) {
        const p = m[1]
          .trim()
          .replace(
            /%([^%]+)%/g,
            (_, v) =>
              process.env[v] ?? process.env[v.toUpperCase()] ?? `%${v}%`,
          );
        if (!p.includes("%") && fs.existsSync(p)) return p;
      }
    } else if (!MAC) {
      const conf = fs.readFileSync(
        path.join(
          process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
          "user-dirs.dirs",
        ),
        "utf8",
      );
      const m = conf.match(/^XDG_DOWNLOAD_DIR="(.+)"$/m);
      if (m) {
        const p = m[1].replace(/^\$HOME/, home);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  const d = path.join(home, "Downloads");
  return fs.existsSync(d) ? d : home;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** A folder name that is valid on Windows, macOS and Linux. */
function safeName(raw: string): string {
  let s = raw
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(s);
  if (chars.length > 80) {
    s = chars.slice(0, 80).join("");
    const cut = s.lastIndexOf(" ");
    if (cut > 40) s = s.slice(0, cut);
    s = s.replace(/[\s\-–—,;:·.]+$/, "");
  }
  s = s.trim().replace(/[. ]+$/, "");
  if (!s) s = "YouTube downloads";
  if (RESERVED.test(s)) s = `${s} (playlist)`;
  return s;
}

const folderKey = (folder: string) => {
  const p = path.resolve(folder);
  return WIN || MAC ? p.toLowerCase() : p;
};

// ---------- listing ----------

type Entry = {
  id: string;
  title: string;
  duration: number | null;
  url: string;
  index: number;
  channel?: string;
  unavailable?: string;
};
type ListJob = {
  id: string;
  url: string;
  state: "running" | "done" | "error" | "cancelled";
  kind: "playlist" | "video";
  title: string;
  count: number;
  expected: number | null;
  entries: Entry[];
  error?: string;
  child: ChildProcess | null;
};
let list: ListJob | null = null;

const YT_COMMON = (): string[] => {
  const args = [
    "--ignore-config",
    "--no-colors",
    "--cache-dir",
    CACHE,
    "--js-runtimes",
    `bun:${process.execPath}`,
    "--socket-timeout",
    "30",
  ];
  return args;
};
const CHILD_ENV = {
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8",
  BUN_BE_BUN: "1",
  NO_COLOR: "1",
};

/** A channel link with no tab lists its tabs; its uploads are what people mean. */
function normalizeUrl(raw: string): string {
  let s = raw.trim();
  if (
    !/^https?:\/\//i.test(s) &&
    /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(s)
  )
    s = `https://${s}`;
  try {
    const u = new URL(s);
    if (
      /(^|\.)youtube\.com$/i.test(u.hostname) &&
      /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/?$/.test(u.pathname)
    ) {
      u.pathname = u.pathname.replace(/\/?$/, "/videos");
      return u.toString();
    }
  } catch {}
  return s;
}

function unavailableReason(e: Json): string | undefined {
  const t = String(e.title ?? "");
  if (/^\[private video\]$/i.test(t) || e.availability === "private")
    return "Private video";
  if (/^\[deleted video\]$/i.test(t)) return "Deleted video";
  if (/^\[(unavailable|removed) video\]$/i.test(t)) return "Unavailable";
  if (e.availability === "subscriber_only") return "Members only";
  if (e.availability === "premium_only") return "YouTube Premium only";
  if (e.availability === "needs_auth") return "Needs sign-in (age-restricted)";
  if (e.live_status === "is_upcoming") return "Not out yet";
  if (e.live_status === "is_live") return "Live right now";
  return undefined;
}

function friendlyError(text: string): {
  reason: string;
  kind: "skip" | "limit" | "network" | "disk" | "busy" | "other";
} {
  const t = text;
  if (/HTTP Error 429|Too Many Requests|rate.?limit/i.test(t))
    return {
      reason: "YouTube is slowing down downloads from this connection",
      kind: "limit",
    };
  if (/not a bot|confirm you.?re not a robot/i.test(t))
    return {
      reason:
        "YouTube asked to confirm this isn't a bot. Wait a while, then retry",
      kind: "limit",
    };
  if (/Private video/i.test(t))
    return { reason: "Private video", kind: "skip" };
  if (/confirm your age|age.restricted|inappropriate for some users/i.test(t))
    return { reason: "Age-restricted (needs a YouTube sign-in)", kind: "skip" };
  if (/members.only|join this channel/i.test(t))
    return { reason: "Members only", kind: "skip" };
  if (/Premieres in|will begin in|live event will begin|is_upcoming/i.test(t))
    return { reason: "Not out yet", kind: "skip" };
  if (/not available in your country|geo.?restrict/i.test(t))
    return { reason: "Not available in your country", kind: "skip" };
  if (
    /copyright|terminated|removed by the uploader|has been removed|Video unavailable|This video is unavailable|does not exist/i.test(
      t,
    )
  )
    return { reason: "Removed or unavailable", kind: "skip" };
  if (/requires payment|purchase/i.test(t))
    return { reason: "Paid video", kind: "skip" };
  if (/No space left|Errno 28|ENOSPC/i.test(t))
    return { reason: "The disk is full", kind: "disk" };
  if (
    /WinError 32|being used by another process|Permission denied|Errno 13|WinError 5/i.test(
      t,
    )
  )
    return {
      reason:
        "The file is open in another app, or the folder can't be written to",
      kind: "busy",
    };
  if (/HTTP Error 4(0[0-9]|10)\b/i.test(t))
    return { reason: "Not found, or private", kind: "skip" };
  if (
    /getaddrinfo|Name or service not known|nodename nor servname|Temporary failure in name resolution|timed out|Connection reset|Connection refused|Network is unreachable|Remote end closed|IncompleteRead|Unable to download|Read timed out|HTTP Error 5\d\d/i.test(
      t,
    )
  )
    return { reason: "Connection problem", kind: "network" };
  if (/Unsupported URL/i.test(t))
    return { reason: "That link isn't a video or playlist", kind: "skip" };
  if (/Requested format is not available/i.test(t))
    return { reason: "No version of this video in that quality", kind: "skip" };
  const lines = t.split(/\r?\n/).filter((l) => /ERROR:/.test(l));
  const last = (lines.pop() ?? t.trim().split(/\r?\n/).pop() ?? "Failed")
    .replace(/^ERROR:\s*/, "")
    .replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, "");
  return {
    reason: last.length > 160 ? `${last.slice(0, 157)}…` : last || "Failed",
    kind: "other",
  };
}

function listErrorWords(text: string): string {
  if (/Unsupported URL|is not a valid URL|valid URL/i.test(text))
    return "That link isn't a YouTube video or playlist.";
  if (
    /playlist does not exist|The playlist does not exist|This playlist type is unviewable/i.test(
      text,
    )
  )
    return "That playlist doesn't exist, or it's private.";
  if (/Incomplete YouTube ID|Incomplete data received/i.test(text))
    return "That link looks cut off. Copy it again from the address bar.";
  if (/HTTP Error 4(0[0-9]|10)\b/i.test(text))
    return "Nothing to download there. Check the link, or the playlist may be private.";
  const f = friendlyError(text);
  if (f.kind === "network")
    return "Couldn't reach YouTube. Check your internet connection, then try again.";
  if (f.kind === "limit") return `${f.reason}.`;
  return f.reason.endsWith(".") ? f.reason : `${f.reason}.`;
}

function lineReader(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine: (line: string) => void,
) {
  if (!stream) return;
  let buf = "";
  stream.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.search(/\r?\n|\r/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + (buf[i] === "\r" && buf[i + 1] === "\n" ? 2 : 1));
      if (line) onLine(line);
    }
  });
  stream.on("end", () => {
    if (buf) onLine(buf);
    buf = "";
  });
}

async function startList(rawUrl: string): Promise<ListJob> {
  if (list?.state === "running") stopTree(list.child);
  const url = normalizeUrl(rawUrl);
  const job: ListJob = {
    id: `l${Date.now()}`,
    url,
    state: "running",
    kind: "playlist",
    title: "",
    count: 0,
    expected: null,
    entries: [],
    child: null,
  };
  list = job;
  bump();
  void (async () => {
    try {
      await ensureYtdlp();
    } catch {
      if (list !== job) return;
      job.state = "error";
      job.error =
        `Couldn't get the downloader. ${tools.ytdlp.error ?? ""}`.trim();
      bump();
      return;
    }
    if (list !== job || job.state !== "running") return;
    const fields =
      "%(.{id,title,duration,url,webpage_url,playlist_title,playlist_id,playlist_index,playlist_count,n_entries,availability,live_status,channel,uploader,_type,ie_key})j";
    const args = [
      ...YT_COMMON(),
      "--flat-playlist",
      "--lazy-playlist",
      "--ignore-errors",
      "--no-warnings",
      "-O",
      fields,
      "--",
      url,
    ];
    const seen = new Set<string>();
    const runList = (attempt: number) => {
      const child = spawn(YTDLP, args, {
        cwd: DATA,
        env: { ...process.env, ...CHILD_ENV },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      job.child = child;
      let err = "";
      lineReader(child.stdout, (line) => {
        if (list !== job) return;
        let e: Json;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (!e.id) return;
        if (e.playlist_title || e.playlist_id) {
          if (!job.title && (e.playlist_title || e.playlist_id))
            job.title = String(e.playlist_title || e.playlist_id);
          if (e.playlist_count || e.n_entries)
            job.expected =
              Number(e.playlist_count || e.n_entries) || job.expected;
        } else if (e._type !== "url") {
          job.kind = "video";
          if (!job.title) job.title = String(e.title ?? e.id);
        }
        // A playlist of playlists (a channel's tabs): skip the nested lists.
        if (
          e._type === "url" &&
          e.ie_key &&
          e.ie_key !== "Youtube" &&
          /playlist|tab/i.test(String(e.ie_key))
        )
          return;
        const key = String(e.id);
        if (seen.has(key)) return;
        seen.add(key);
        const index = Number(e.playlist_index) || job.entries.length + 1;
        job.entries.push({
          id: key,
          title: String(e.title ?? key),
          duration:
            typeof e.duration === "number" ? Math.round(e.duration) : null,
          url: String(
            e.webpage_url ||
              (/^https?:/.test(String(e.url))
                ? e.url
                : `https://www.youtube.com/watch?v=${key}`),
          ),
          index,
          channel: e.channel || e.uploader || undefined,
          unavailable: unavailableReason(e),
        });
        job.count = job.entries.length;
        bump();
      });
      lineReader(child.stderr, (line) => {
        if (err.length < 20_000) err += `${line}\n`;
      });
      child.on("error", (e) => {
        err += errText(e);
      });
      child.on("close", (code) => {
        if (list !== job || job.state !== "running") return;
        job.child = null;
        if (job.entries.length) {
          job.state = "done";
          if (!job.title)
            job.title =
              job.entries.length === 1
                ? job.entries[0].title
                : "YouTube playlist";
          if (job.kind === "video" && job.entries.length > 1)
            job.kind = "playlist";
        } else if (
          code !== 0 &&
          attempt === 0 &&
          !/Unsupported URL|does not exist|Private|unavailable|not a valid URL|Incomplete YouTube ID/i.test(
            err,
          )
        ) {
          // YouTube sometimes answers one request badly: try once more before saying it failed.
          logLine(
            `list retry (${url}): ${err
              .split(/\r?\n/)
              .filter((l) => /ERROR/.test(l))
              .join(" | ")
              .slice(0, 300)}`,
          );
          setTimeout(() => {
            if (list === job && job.state === "running") runList(1);
          }, 1500);
          return;
        } else {
          job.state = "error";
          job.error =
            code === 0 ? "That playlist is empty." : listErrorWords(err);
          if (code !== 0)
            logLine(
              `list failed (${url}): ${err
                .split(/\r?\n/)
                .filter((l) => /ERROR/.test(l))
                .join(" | ")
                .slice(0, 600)}`,
            );
        }
        bump();
      });
    };
    runList(0);
  })();
  return job;
}

// ---------- downloading ----------

type ItemState = {
  id: string;
  title: string;
  status: "queued" | "active" | "done" | "skipped" | "failed" | "cancelled";
  pct: number;
  stage?: "video" | "audio" | "converting" | "waiting" | "starting";
  speed?: number | null;
  eta?: number | null;
  reason?: string;
  file?: string;
  v: number;
};
type DlJob = {
  id: string;
  state: "preparing" | "running" | "done" | "cancelled" | "stopped";
  mode: "video" | "audio";
  quality: string;
  folder: string;
  total: number;
  note?: string;
  error?: string;
  noConverter: boolean;
  items: Map<string, ItemState>;
  order: { id: string; url: string; title: string; index: number }[];
  numbered: boolean;
  child: ChildProcess | null;
  cancelled: boolean;
  startedAt: number;
};
let job: DlJob | null = null;
jobRunning = () =>
  !!job && (job.state === "running" || job.state === "preparing");

const setItem = (j: DlJob, id: string, patch: Partial<ItemState>) => {
  const it = j.items.get(id);
  if (!it) return;
  Object.assign(it, patch);
  bump();
  it.v = stateVersion;
};

function formatArgs(
  mode: "video" | "audio",
  quality: string,
  haveFfmpeg: boolean,
): string[] {
  if (mode === "audio") {
    if (!haveFfmpeg)
      return ["-f", "ba[ext=m4a]/ba[acodec^=mp4a]/b[ext=mp4]/ba/b"];
    const q =
      quality === "320"
        ? "320K"
        : quality === "192"
          ? "192K"
          : quality === "128"
            ? "128K"
            : "0";
    return [
      "-f",
      "ba/b",
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      q,
      "--embed-metadata",
      "--embed-thumbnail",
      "--convert-thumbnails",
      "jpg",
    ];
  }
  if (!haveFfmpeg) return ["-f", "b[ext=mp4]/b"];
  const h = /^\d+$/.test(quality) ? quality : "";
  return [
    "-S",
    h ? `res:${h},vcodec:h264,acodec:aac` : "res,vcodec:h264,acodec:aac",
    "--merge-output-format",
    "mp4",
    "--remux-video",
    "mp4",
    "--embed-metadata",
  ];
}

const PROGRESS =
  "download:@@P %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s %(info.format_id)s";
const PP = "postprocess:@@Q %(progress.status)s %(progress.postprocessor)s";

function runItem(
  j: DlJob,
  entry: { id: string; url: string; title: string; index: number },
  ffmpegPath: string | null,
): Promise<
  { ok: true; file?: string; already: boolean } | { ok: false; text: string }
> {
  return new Promise((resolve) => {
    const tmp = path.join(TMP, j.id, entry.id.replace(/[^\w-]/g, "_"));
    fs.mkdirSync(tmp, { recursive: true });
    const width = Math.max(
      2,
      String(j.order.reduce((m, e) => Math.max(m, e.index), 0)).length,
    );
    const prefix = j.numbered
      ? `${String(entry.index).padStart(width, "0")} - `
      : "";
    const args = [
      ...YT_COMMON(),
      "--no-playlist",
      "--newline",
      "--quiet",
      "--progress",
      "--no-mtime",
      "--no-overwrites",
      "--continue",
      "--retries",
      "5",
      "--fragment-retries",
      "5",
      "--concurrent-fragments",
      "4",
      "--windows-filenames",
      "--trim-filenames",
      "180",
      "-P",
      `home:${j.folder}`,
      "-P",
      `temp:${tmp}`,
      "-o",
      `${prefix}%(title).120B.%(ext)s`,
      "--progress-template",
      PROGRESS,
      "--progress-template",
      PP,
      "--print",
      "after_move:@@F %(filepath)s",
      ...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
      ...formatArgs(j.mode, j.quality, !!ffmpegPath),
      "--",
      entry.url,
    ];
    let child: ChildProcess;
    try {
      child = spawn(YTDLP, args, {
        cwd: DATA,
        env: { ...process.env, ...CHILD_ENV },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ ok: false, text: errText(e) });
      return;
    }
    j.child = child;
    let err = "";
    let file: string | undefined;
    let parts: string[] = [];
    let downloaded = false;
    const twoParts = j.mode === "video" && !!ffmpegPath;
    lineReader(child.stdout, (line) => {
      if (line.startsWith("@@F ")) {
        file = line.slice(4).trim();
        return;
      }
      if (line.startsWith("@@Q ")) {
        const [, status] = line.split(" ");
        if (status === "started" || status === "processing")
          setItem(j, entry.id, {
            stage: "converting",
            pct: Math.max(j.items.get(entry.id)!.pct, 0.97),
            speed: null,
            eta: null,
          });
        return;
      }
      if (line.startsWith("@@P ")) {
        const [, status, got, total, estimate, speed, eta, fmt] =
          line.split(" ");
        downloaded = true;
        if (fmt && !parts.includes(fmt)) parts.push(fmt);
        const n = (s: string) =>
          s && s !== "NA" && s !== "None" ? Number(s) : NaN;
        const size = n(total) || n(estimate);
        const frac =
          status === "finished" ? 1 : size > 0 ? Math.min(1, n(got) / size) : 0;
        const part = Math.max(0, parts.indexOf(fmt));
        const pct = twoParts
          ? part === 0
            ? frac * 0.88
            : 0.88 + frac * 0.1
          : frac * 0.98;
        const isAudio = j.mode === "audio" || (twoParts && part > 0);
        setItem(j, entry.id, {
          stage: isAudio ? "audio" : "video",
          pct: Math.min(0.98, pct),
          speed: Number.isFinite(n(speed)) ? n(speed) : null,
          eta: Number.isFinite(n(eta)) ? n(eta) : null,
        });
      }
    });
    lineReader(child.stderr, (line) => {
      if (err.length < 40_000) err += `${line}\n`;
    });
    child.on("error", (e) => {
      err += errText(e);
    });
    child.on("close", (code) => {
      j.child = null;
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {}
      if (code === 0) resolve({ ok: true, file, already: !downloaded });
      else resolve({ ok: false, text: err || `exit ${code}` });
    });
  });
}

async function runJob(j: DlJob) {
  // A converter is needed for MP3 and for anything above 360p.
  let ffmpegPath: string | null = null;
  if (!j.noConverter) {
    if (!(await ffmpegReady())) {
      j.note = "converter";
      bump();
      try {
        await ensureFfmpeg();
      } catch {
        if (j.cancelled) return finish(j);
        j.state = "stopped";
        j.error = `converter:${tools.ffmpeg.error ?? "Couldn't get the converter."}`;
        for (const it of j.items.values())
          if (it.status === "queued")
            setItem(j, it.id, { status: "cancelled", reason: "Not started" });
        bump();
        return;
      }
    }
    ffmpegPath = tools.ffmpeg.path ?? null;
  }
  j.note = undefined;
  if (j.cancelled) return finish(j);
  try {
    await ensureYtdlp();
  } catch {
    j.state = "stopped";
    j.error = `Couldn't get the downloader. ${tools.ytdlp.error ?? ""}`.trim();
    for (const it of j.items.values())
      if (it.status === "queued")
        setItem(j, it.id, { status: "cancelled", reason: "Not started" });
    bump();
    return;
  }
  j.state = "running";
  bump();
  let limitStrikes = 0;
  for (const entry of j.order) {
    if (j.cancelled) break;
    const it = j.items.get(entry.id)!;
    if (it.status !== "queued") continue;
    const key = `${folderKey(j.folder)}|${entry.id}|${j.mode}`;
    const known = manifest[key];
    if (known?.file && fs.existsSync(known.file)) {
      setItem(j, entry.id, {
        status: "skipped",
        pct: 1,
        file: known.file,
        reason: "Already in the folder",
      });
      continue;
    }
    let attempt = 0;
    for (;;) {
      setItem(j, entry.id, {
        status: "active",
        stage: "starting",
        pct: 0,
        speed: null,
        eta: null,
        reason: undefined,
      });
      const r = await runItem(j, entry, ffmpegPath);
      if (j.cancelled) {
        setItem(j, entry.id, {
          status: "cancelled",
          pct: 0,
          stage: undefined,
          reason: "Cancelled",
        });
        break;
      }
      if (r.ok) {
        limitStrikes = 0;
        const file = r.file && fs.existsSync(r.file) ? r.file : undefined;
        if (file) {
          manifest[key] = { file, at: Date.now() };
          saveManifest();
        }
        setItem(j, entry.id, {
          status: r.already ? "skipped" : "done",
          pct: 1,
          stage: undefined,
          speed: null,
          eta: null,
          file,
          reason: r.already ? "Already in the folder" : undefined,
        });
        break;
      }
      const f = friendlyError(r.text);
      logLine(
        `download failed [${entry.id}] ${r.text
          .split(/\r?\n/)
          .filter((l) => /ERROR/.test(l))
          .join(" | ")
          .slice(0, 600)}`,
      );
      attempt += 1;
      if (f.kind === "limit" && attempt <= 2) {
        limitStrikes += 1;
        const wait = 45 * attempt;
        for (let s = wait; s > 0 && !j.cancelled; s -= 1) {
          setItem(j, entry.id, {
            status: "active",
            stage: "waiting",
            eta: s,
            speed: null,
            reason: f.reason,
          });
          await sleep(1000);
        }
        if (j.cancelled) continue;
        continue;
      }
      if (f.kind === "network" && attempt <= 2) {
        setItem(j, entry.id, {
          status: "active",
          stage: "waiting",
          eta: 5,
          reason: "Connection problem, trying again",
        });
        await sleep(5000);
        continue;
      }
      setItem(j, entry.id, {
        status: "failed",
        pct: 0,
        stage: undefined,
        speed: null,
        eta: null,
        reason: f.reason,
      });
      if (f.kind === "disk") {
        j.error = "The disk is full. Free up some space, then retry.";
        j.cancelled = true;
      } else if (f.kind === "limit" && limitStrikes >= 3) {
        j.error =
          "YouTube is limiting downloads from this connection. Wait a few minutes, then retry.";
        j.cancelled = true;
      }
      break;
    }
  }
  finish(j);
}

function finish(j: DlJob) {
  for (const it of j.items.values())
    if (it.status === "queued" || it.status === "active")
      setItem(j, it.id, {
        status: "cancelled",
        stage: undefined,
        pct: 0,
        reason: j.error ? "Not started" : "Cancelled",
      });
  j.state = j.error ? "stopped" : j.cancelled ? "cancelled" : "done";
  j.child = null;
  try {
    fs.rmSync(path.join(TMP, j.id), { recursive: true, force: true });
  } catch {}
  bump();
}

function startJob(
  body: Json,
): { ok: true; id: string } | { ok: false; error: string } {
  if (jobRunning())
    return { ok: false, error: "A download is already running." };
  const items: { id: string; url: string; title: string; index: number }[] =
    Array.isArray(body.items) ? body.items : [];
  if (!items.length) return { ok: false, error: "Choose at least one video." };
  const folder = String(body.folder ?? "").trim();
  if (!folder || !path.isAbsolute(folder))
    return { ok: false, error: "Choose a folder to save to." };
  try {
    fs.mkdirSync(folder, { recursive: true });
    const probe = path.join(folder, `.stella-write-check-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.unlinkSync(probe);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return {
      ok: false,
      error:
        code === "ENOSPC"
          ? "That disk is full."
          : "Stella can't save to that folder. Choose another one.",
    };
  }
  try {
    const st = fs.statfsSync(folder);
    if (Number(st.bavail) * Number(st.bsize) < 200 * 1024 * 1024)
      return {
        ok: false,
        error:
          "That disk is almost full. Free up some space or choose another folder.",
      };
  } catch {}
  const mode = body.mode === "audio" ? "audio" : "video";
  const j: DlJob = {
    id: `d${Date.now()}`,
    state: "preparing",
    mode,
    quality: String(body.quality ?? "best"),
    folder,
    total: items.length,
    noConverter: !!body.noConverter,
    items: new Map(),
    order: items.map((e) => ({
      id: String(e.id),
      url: String(e.url),
      title: String(e.title ?? e.id),
      index: Number(e.index) || 1,
    })),
    numbered: !!body.numbered,
    child: null,
    cancelled: false,
    startedAt: Date.now(),
  };
  for (const e of j.order)
    j.items.set(e.id, {
      id: e.id,
      title: e.title,
      status: "queued",
      pct: 0,
      v: stateVersion,
    });
  job = j;
  bump();
  void runJob(j).catch((e) => {
    j.error = networkWords(e);
    finish(j);
  });
  return { ok: true, id: j.id };
}

function jobSummary(j: DlJob, since: number) {
  let done = 0,
    failed = 0,
    skipped = 0,
    cancelled = 0,
    activePct = 0;
  let current: ItemState | null = null;
  const changed: Omit<ItemState, "v">[] = [];
  for (const it of j.items.values()) {
    if (it.status === "done") done += 1;
    else if (it.status === "failed") failed += 1;
    else if (it.status === "skipped") skipped += 1;
    else if (it.status === "cancelled") cancelled += 1;
    else if (it.status === "active") {
      current = it;
      activePct = it.pct;
    }
    if (it.v > since)
      changed.push({
        id: it.id,
        title: it.title,
        status: it.status,
        pct: it.pct,
        stage: it.stage,
        speed: it.speed,
        eta: it.eta,
        reason: it.reason,
        file: it.file,
      });
  }
  return {
    id: j.id,
    state: j.state,
    mode: j.mode,
    quality: j.quality,
    folder: j.folder,
    total: j.total,
    note: j.note,
    error: j.error,
    noConverter: j.noConverter,
    done,
    failed,
    skipped,
    cancelled,
    progress: j.total
      ? (done + failed + skipped + cancelled + activePct) / j.total
      : 0,
    current: current
      ? {
          id: current.id,
          title: current.title,
          stage: current.stage,
          pct: current.pct,
          speed: current.speed,
          eta: current.eta,
          reason: current.reason,
        }
      : null,
    items: changed,
  };
}

function openFolder(p: string): boolean {
  if (!p || !path.isAbsolute(p) || !fs.existsSync(p)) return false;
  const target = fs.statSync(p).isDirectory() ? p : path.dirname(p);
  const [cmd, args] = WIN
    ? ["explorer.exe", [target]]
    : MAC
      ? ["open", [target]]
      : ["xdg-open", [target]];
  try {
    const child = spawn(cmd as string, args as string[], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// ---------- HTTP ----------

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT),
  idleTimeout: 60,
  async fetch(req) {
    if (req.headers.get("x-stella-helper-token") !== TOKEN)
      return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    const body: Json =
      req.method === "POST"
        ? (((await req.json().catch(() => ({}))) as Json) ?? {})
        : {};
    try {
      switch (url.pathname) {
        case "/health":
          return json({ ok: true });
        case "/state": {
          const since = Number(url.searchParams.get("since")) || 0;
          return json({
            version: stateVersion,
            platform: process.platform,
            downloads: downloadsDir(),
            tools: { ytdlp: tools.ytdlp, ffmpeg: tools.ffmpeg },
            list: list
              ? {
                  id: list.id,
                  url: list.url,
                  state: list.state,
                  kind: list.kind,
                  title: list.title,
                  count: list.count,
                  expected: list.expected,
                  error: list.error,
                }
              : null,
            job: job ? jobSummary(job, since) : null,
          });
        }
        case "/list": {
          const raw = String(body.url ?? "").trim();
          if (!raw)
            return json({ ok: false, error: "Paste a link first." }, 400);
          const j = await startList(raw);
          return json({ ok: true, id: j.id });
        }
        case "/list/entries":
          return json({ id: list?.id ?? null, entries: list?.entries ?? [] });
        case "/list/cancel":
          if (list?.state === "running") {
            list.state = "cancelled";
            stopTree(list.child);
            bump();
          }
          return json({ ok: true });
        case "/list/clear":
          if (list?.state === "running") stopTree(list.child);
          list = null;
          bump();
          return json({ ok: true });
        case "/folder": {
          const base = downloadsDir();
          const title = String(body.title ?? "").trim();
          return json({
            base,
            folder: title ? path.join(base, safeName(title)) : base,
          });
        }
        case "/download":
          return json(startJob(body));
        case "/download/cancel":
          if (job && jobRunning()) {
            job.cancelled = true;
            stopTree(job.child);
            if (job.state === "preparing") finish(job);
            bump();
          }
          return json({ ok: true });
        case "/download/clear":
          if (!jobRunning()) {
            job = null;
            bump();
          }
          return json({ ok: true });
        case "/tools/retry":
          if (body.tool === "ffmpeg") {
            void ensureFfmpeg().catch(() => {});
          } else void ensureYtdlp(true).catch(() => {});
          return json({ ok: true });
        case "/tools/ffmpeg":
          // Fetch the converter ahead of a job that will need it.
          void ffmpegReady()
            .then((ok) => {
              if (!ok) return ensureFfmpeg();
            })
            .catch(() => {});
          return json({ ok: true });
        case "/open":
          return json({ ok: openFolder(String(body.path ?? "")) });
        default:
          return json({ ok: false, error: "not found" }, 404);
      }
    } catch (e) {
      console.error(e);
      return json({ ok: false, error: errText(e) }, 500);
    }
  },
});

const shutdown = () => {
  if (list?.child) stopTree(list.child);
  if (job?.child) stopTree(job.child);
  setTimeout(() => process.exit(0), 200);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Get the downloader as soon as the App opens, so the first link doesn't wait for it.
void ensureYtdlp().catch(() => {});
void ffmpegReady().catch(() => {});
console.log(`youtube-playlist-downloader helper on ${process.env.PORT}`);
