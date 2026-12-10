// Spotify History's helper: reads Spotify's Extended Streaming History or Account data download (the
// ZIP or its unzipped folder), keeps the plays in memory and answers the App's questions about them
// (top artists, songs and albums, hours by year, month and hour of day). From a ZIP it reads only the
// listening-history files. It only reads: nothing is written or sent anywhere. It answers only the
// App (x-stella-helper-token) on 127.0.0.1.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { inflateRawSync } from "node:zlib";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";

// ───────── ZIP reading: only the central directory and the entries asked for, never the whole file ─────────
type ZipEntry = { name: string; method: number; csize: number; size: number; offset: number };

function readAt(fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

/** The entries of a ZIP (ZIP64 too), or null when it isn't one. */
function zipEntries(fd: number, fileSize: number): ZipEntry[] | null {
  const tailLen = Math.min(fileSize, 65557);
  const tail = readAt(fd, fileSize - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOff = tail.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
      const z64 = Number(tail.readBigUInt64LE(loc + 8));
      const rec = readAt(fd, z64, 56);
      if (rec.readUInt32LE(0) === 0x06064b50) {
        count = Number(rec.readBigUInt64LE(32));
        cdSize = Number(rec.readBigUInt64LE(40));
        cdOff = Number(rec.readBigUInt64LE(48));
      }
    }
  }
  const cd = readAt(fd, cdOff, cdSize);
  const out: ZipEntry[] = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let offset = cd.readUInt32LE(p + 42);
    const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
    const name = flags & 0x800 ? nameBuf.toString("utf8") : nameBuf.toString("latin1");
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 1) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      e += 4 + len;
    }
    out.push({ name: name.replace(/\\/g, "/"), method, csize, size, offset });
    p = extraEnd + commentLen;
  }
  return out;
}

/** One entry's bytes (stored or deflated). */
function zipRead(fd: number, entry: ZipEntry): Buffer {
  const head = readAt(fd, entry.offset, 30);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`${entry.name} is damaged in the ZIP`);
  const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const raw = readAt(fd, start, entry.csize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`${entry.name} is packed in a way this can't read (method ${entry.method})`);
}

const EXTENDED = /(^|\/)(Streaming_History_(Audio|Video)_[^/]*|endsong_\d+)\.json$/i;
const ACCOUNT = /(^|\/)StreamingHistory(_music|_podcast)?_?\d*\.json$/i;

// plays, column by column
let ts = new Float64Array(0);
let ms = new Float64Array(0);
let track = new Int32Array(0);
let artist = new Int32Array(0);
let album = new Int32Array(0);
let kind = new Uint8Array(0); // 0 music, 1 podcast, 2 audiobook
let skipped = new Uint8Array(0);
const names = { track: [] as string[], artist: [] as string[], album: [] as string[] };
let loaded: { sources: string[]; extended: boolean; plays: number; first: number; last: number } | null = null;

type Raw = { ts: number; ms: number; track: string; artist: string; album: string; kind: number; skipped: boolean };

function parseFile(text: string, extended: boolean, podcastFile: boolean, out: Raw[]) {
  const data = JSON.parse(text.replace(/^\uFEFF/, "")) as Array<Record<string, unknown>>;
  if (!Array.isArray(data)) return;
  for (const r of data) {
    if (extended) {
      const t = Date.parse(String(r.ts ?? ""));
      const m = Number(r.ms_played) || 0;
      if (!Number.isFinite(t)) continue;
      const song = r.master_metadata_track_name as string | null;
      const ep = r.episode_name as string | null;
      const book = (r.audiobook_title as string | null) ?? null;
      if (song) out.push({ ts: t, ms: m, track: song, artist: String(r.master_metadata_album_artist_name ?? "Unknown artist"), album: String(r.master_metadata_album_album_name ?? ""), kind: 0, skipped: !!r.skipped });
      else if (ep) out.push({ ts: t, ms: m, track: ep, artist: String(r.episode_show_name ?? "Unknown show"), album: "", kind: 1, skipped: !!r.skipped });
      else if (book) out.push({ ts: t, ms: m, track: String(r.audiobook_chapter_title ?? book), artist: book, album: "", kind: 2, skipped: !!r.skipped });
    } else {
      const end = String(r.endTime ?? "");
      const t = Date.parse(end.includes("T") ? end : end.replace(" ", "T") + "Z");
      const m = Number(r.msPlayed) || 0;
      if (!Number.isFinite(t)) continue;
      if (r.podcastName || podcastFile) out.push({ ts: t - m, ms: m, track: String(r.episodeName ?? r.trackName ?? ""), artist: String(r.podcastName ?? r.artistName ?? "Unknown show"), album: "", kind: 1, skipped: false });
      else out.push({ ts: t - m, ms: m, track: String(r.trackName ?? ""), artist: String(r.artistName ?? "Unknown artist"), album: "", kind: 0, skipped: false });
    }
  }
}

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (rel: string, depth: number) => {
    if (depth > 5 || out.length > 20_000) return;
    let list: import("node:fs").Dirent[];
    try {
      list = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) visit(r, depth + 1);
      else out.push(r);
    }
  };
  visit("", 0);
  return out;
}

function load(paths: string[]) {
  const raws: Raw[] = [];
  const sources: string[] = [];
  let anyExtended = false;
  const files: Array<{ path: string; read: () => string }> = [];
  const fds: number[] = [];
  try {
    for (const p of paths) {
      if (!isAbsolute(p)) throw new Error("Not a full path");
      const st = statSync(p);
      sources.push(basename(p));
      if (st.isDirectory()) for (const rel of walk(p)) files.push({ path: rel, read: () => readFileSync(join(p, rel), "utf8") });
      else {
        const fd = openSync(p, "r");
        fds.push(fd);
        const entries = zipEntries(fd, st.size);
        if (entries) for (const e of entries) files.push({ path: e.name, read: () => zipRead(fd, e).toString("utf8") });
        else files.push({ path: basename(p), read: () => readFileSync(p, "utf8") });
      }
    }
    const ext = files.filter((f) => EXTENDED.test(f.path));
    anyExtended = ext.length > 0;
    // Extended history covers everything the shorter Account data has, so the two are never added up.
    const use = anyExtended ? ext : files.filter((f) => ACCOUNT.test(f.path));
    if (!use.length) {
      throw new Error(
        files.some((f) => /spotify|Userdata\.json|YourLibrary\.json|Playlist\d*\.json/i.test(f.path))
          ? "This Spotify download has no listening history in it. Ask Spotify for Extended streaming history on its Privacy page."
          : "This doesn’t look like a Spotify data download. Pick the my_spotify_data.zip Spotify sent you, or the folder you unzipped it into.",
      );
    }
    for (const f of use) parseFile(f.read(), anyExtended, /podcast/i.test(f.path), raws);
  } finally {
    for (const fd of fds) closeSync(fd);
  }
  // the same play can be in two files (a download opened twice); keep one
  raws.sort((a, b) => a.ts - b.ts || a.track.localeCompare(b.track));
  const kept: Raw[] = [];
  for (const r of raws) {
    const prev = kept[kept.length - 1];
    if (prev && prev.ts === r.ts && prev.track === r.track && prev.ms === r.ms) continue;
    kept.push(r);
  }
  const ids = { track: new Map<string, number>(), artist: new Map<string, number>(), album: new Map<string, number>() };
  names.track = [];
  names.artist = [];
  names.album = [];
  const id = (k: "track" | "artist" | "album", s: string) => {
    let v = ids[k].get(s);
    if (v === undefined) {
      v = names[k].length;
      ids[k].set(s, v);
      names[k].push(s);
    }
    return v;
  };
  const n = kept.length;
  ts = new Float64Array(n);
  ms = new Float64Array(n);
  track = new Int32Array(n);
  artist = new Int32Array(n);
  album = new Int32Array(n);
  kind = new Uint8Array(n);
  skipped = new Uint8Array(n);
  kept.forEach((r, i) => {
    ts[i] = r.ts;
    ms[i] = r.ms;
    artist[i] = id("artist", r.artist);
    // a song is its title and artist: two songs can share a title
    track[i] = id("track", `${r.track}\u0000${r.artist}`);
    album[i] = r.album ? id("album", `${r.album}\u0000${r.artist}`) : -1;
    kind[i] = r.kind;
    skipped[i] = r.skipped ? 1 : 0;
  });
  loaded = { sources, extended: anyExtended, plays: n, first: n ? ts[0]! : 0, last: n ? ts[n - 1]! : 0 };
  const years = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const y = new Date(ts[i]!).getFullYear();
    years.set(y, (years.get(y) ?? 0) + ms[i]!);
  }
  const kinds = [0, 0, 0];
  for (let i = 0; i < n; i++) kinds[kind[i]!]! += 1;
  return { ...loaded, years: [...years.entries()].sort((a, b) => a[0] - b[0]).map(([year, m]) => ({ year, hours: m / 3_600_000 })), kinds };
}

type Query = { year?: number | null; kind?: number; minSec?: number; artist?: string | null; top?: number };

function stats(q: Query) {
  if (!loaded) throw new Error("Open your Spotify download first.");
  const k = q.kind ?? 0;
  const minMs = (q.minSec ?? 0) * 1000;
  const year = q.year ?? null;
  const top = Math.min(200, q.top ?? 100);
  const onlyArtist = q.artist != null ? names.artist.indexOf(q.artist) : -1;
  if (q.artist != null && onlyArtist < 0) throw new Error("That artist isn’t in your history.");
  const byArtist = new Map<number, [number, number]>();
  const byTrack = new Map<number, [number, number]>();
  const byAlbum = new Map<number, [number, number]>();
  const buckets = new Map<number, number>();
  const hours = new Array<number>(24).fill(0);
  const weekdays = new Array<number>(7).fill(0);
  let total = 0;
  let plays = 0;
  let skips = 0;
  let firstAt = 0;
  const days = new Set<number>();
  const add = (m: Map<number, [number, number]>, key: number, v: number) => {
    const e = m.get(key);
    if (e) {
      e[0] += v;
      e[1] += 1;
    } else m.set(key, [v, 1]);
  };
  for (let i = 0; i < ts.length; i++) {
    if (kind[i] !== k) continue;
    const m = ms[i]!;
    if (m < minMs) continue;
    if (onlyArtist >= 0 && artist[i] !== onlyArtist) continue;
    const d = new Date(ts[i]!);
    const y = d.getFullYear();
    if (year !== null && y !== year) continue;
    total += m;
    plays += 1;
    if (skipped[i]) skips += 1;
    if (!firstAt) firstAt = ts[i]!;
    add(byArtist, artist[i]!, m);
    add(byTrack, track[i]!, m);
    if (album[i]! >= 0) add(byAlbum, album[i]!, m);
    buckets.set(year === null ? y : d.getMonth(), (buckets.get(year === null ? y : d.getMonth()) ?? 0) + m);
    hours[d.getHours()] += m;
    weekdays[d.getDay()] += m;
    days.add(Math.floor((ts[i]! - d.getTimezoneOffset() * 60_000) / 86_400_000));
  }
  const rank = (m: Map<number, [number, number]>, label: (id: number) => { name: string; by?: string }) =>
    [...m.entries()]
      .sort((a, b) => b[1][0] - a[1][0])
      .slice(0, top)
      .map(([id, [v, c]]) => ({ ...label(id), hours: v / 3_600_000, plays: c }));
  const split = (s: string) => {
    const at = s.indexOf("\u0000");
    return at < 0 ? { name: s } : { name: s.slice(0, at), by: s.slice(at + 1) };
  };
  return {
    hours: total / 3_600_000,
    plays,
    skips,
    days: days.size,
    firstAt,
    artists: byArtist.size,
    tracks: byTrack.size,
    topArtists: rank(byArtist, (id) => ({ name: names.artist[id]! })),
    topTracks: rank(byTrack, (id) => split(names.track[id]!)),
    topAlbums: rank(byAlbum, (id) => split(names.album[id]!)),
    buckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([key, v]) => ({ key, hours: v / 3_600_000 })),
    hourOfDay: hours.map((v) => v / 3_600_000),
    weekdays: weekdays.map((v) => v / 3_600_000),
  };
}

function explain(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return "It isn’t there anymore.";
  if (code === "EACCES" || code === "EPERM") return "The system won’t let Stella read it.";
  if (error instanceof SyntaxError) return "A file in this download is damaged. Download it from Spotify again.";
  return (error as Error)?.message || String(error);
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    if (url.pathname === "/ok") return Response.json({ ok: true, version: 1, loaded: !!loaded });
    try {
      if (url.pathname === "/load" && req.method === "POST") {
        const body = (await req.json()) as { paths?: unknown };
        const paths = Array.isArray(body?.paths) ? body.paths.filter((p): p is string => typeof p === "string").slice(0, 8) : [];
        if (!paths.length) return Response.json({ error: "No file given." });
        return Response.json(load(paths));
      }
      if (url.pathname === "/stats" && req.method === "POST") return Response.json(stats((await req.json()) as Query));
      if (url.pathname === "/artists" && req.method === "POST") {
        const { q } = (await req.json()) as { q?: string };
        const needle = String(q ?? "").toLowerCase();
        return Response.json({ artists: names.artist.filter((a) => a.toLowerCase().includes(needle)).slice(0, 12) });
      }
    } catch (error) {
      return Response.json({ error: explain(error) });
    }
    return new Response("not found", { status: 404 });
  },
});