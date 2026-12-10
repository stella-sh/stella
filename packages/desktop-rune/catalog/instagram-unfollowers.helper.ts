// Instagram Unfollowers' helper: reads the follower lists out of an Instagram data download, a ZIP or
// its unzipped folder, in JSON or HTML. From a ZIP it reads only the central directory and the few
// files it needs, so a download with years of photos opens as fast as a small one. It only reads:
// nothing is written, moved or sent anywhere. It answers only the App (x-stella-helper-token) on 127.0.0.1.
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

type Person = [username: string, at: number];
type Read = {
  name: string;
  account: string;
  exportedAt: number;
  followers: Person[];
  following: Person[];
  pending: Person[];
  format: "json" | "html";
};

const KINDS: Array<[keyof Pick<Read, "followers" | "following" | "pending">, RegExp]> = [
  ["followers", /(^|\/)followers(_\d+)?\.(json|html)$/i],
  ["following", /(^|\/)following\.(json|html)$/i],
  ["pending", /(^|\/)pending_follow_requests\.(json|html)$/i],
];
const PERSONAL = /(^|\/)personal_information\.json$/i;
const NOT_PROFILES = new Set(["_u", "accounts", "explore", "p", "reel", "reels", "stories", "direct", "about", "legal", "privacy", "help", "web"]);
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

function kindOf(path: string): keyof Pick<Read, "followers" | "following" | "pending"> | null {
  if (/(^|\/)threads\//i.test(path)) return null; // Threads keeps its own followers list in the same download
  for (const [kind, re] of KINDS) if (re.test(path)) return kind;
  return null;
}

function userFromHref(href: unknown): string {
  if (typeof href !== "string") return "";
  const m = href.match(/instagram\.com\/(?:_u\/)?([A-Za-z0-9._]{1,30})\/?(?:[?#].*)?$/i);
  return m && !NOT_PROFILES.has(m[1]!.toLowerCase()) ? m[1]! : "";
}

function fromJson(text: string): Person[] {
  const data = JSON.parse(text) as unknown;
  const items: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? (Object.values(data as Record<string, unknown>).find(Array.isArray) as unknown[] | undefined) ?? []
      : [];
  const out: Person[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { title?: unknown; string_list_data?: Array<{ value?: unknown; href?: unknown; timestamp?: unknown }> };
    const s = Array.isArray(rec.string_list_data) ? rec.string_list_data[0] : undefined;
    const name = [s?.value, rec.title].find((v): v is string => typeof v === "string" && USERNAME.test(v.trim()))?.trim() || userFromHref(s?.href);
    if (!name) continue;
    out.push([name, typeof s?.timestamp === "number" ? s.timestamp * 1000 : 0]);
  }
  return out;
}

function fromHtml(html: string): Person[] {
  const out: Person[] = [];
  const parts = html.split(/<a\s/i).slice(1);
  for (const part of parts) {
    const href = part.match(/href="([^"]+)"/i)?.[1];
    const name = userFromHref(href?.replace(/&amp;/g, "&"));
    if (!name) continue;
    const date = part.match(/([A-Z][a-z]{2} \d{1,2}, \d{4}(?:,? \d{1,2}:\d{2}\s*[ap]m)?)/i)?.[1];
    const at = date ? Date.parse(date.replace(",", "").replace(/(\d)([ap]m)$/i, "$1 $2")) : NaN;
    out.push([name, Number.isFinite(at) ? at : 0]);
  }
  return out;
}

function dedupe(list: Person[]): Person[] {
  const seen = new Map<string, Person>();
  for (const p of list) {
    const key = p[0].toLowerCase();
    const had = seen.get(key);
    if (!had || (!had[1] && p[1])) seen.set(key, p);
  }
  return [...seen.values()];
}

function accountFrom(text: string): string {
  try {
    const data = JSON.parse(text) as { profile_user?: Array<{ string_map_data?: Record<string, { value?: string }> }> };
    const map = data.profile_user?.[0]?.string_map_data ?? {};
    const v = map.Username?.value ?? map["User name"]?.value;
    return typeof v === "string" && USERNAME.test(v) ? v : "";
  } catch {
    return "";
  }
}

/** Every file below a folder, as paths relative to it (the media folders skipped). */
function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (rel: string, depth: number) => {
    if (depth > 7 || out.length > 50_000) return;
    let names: import("node:fs").Dirent[];
    try {
      names = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (!/^(media|photos|videos|stories|reels|posts|archived_posts)$/i.test(d.name)) visit(r, depth + 1);
      } else out.push(r);
    }
  };
  visit("", 0);
  return out;
}

function decode(buf: Buffer): string {
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

function read(path: string): Read {
  if (!isAbsolute(path)) throw new Error("Not a full path");
  const st = statSync(path);
  const files: Array<{ path: string; load: () => string }> = [];
  let fd = -1;
  try {
    if (st.isDirectory()) {
      for (const rel of walk(path)) files.push({ path: rel, load: () => decode(readFileSync(join(path, rel))) });
    } else {
      fd = openSync(path, "r");
      const entries = zipEntries(fd, st.size);
      if (!entries) {
        // a single followers_1.json or following.html picked on its own
        files.push({ path: basename(path), load: () => decode(readFileSync(path)) });
      } else {
        const f = fd;
        for (const e of entries) if (!e.name.endsWith("/")) files.push({ path: e.name, load: () => decode(zipRead(f, e)) });
      }
    }
    const lists: Record<"followers" | "following" | "pending", Person[]> = { followers: [], following: [], pending: [] };
    const found = files.filter((f) => kindOf(f.path));
    // A download in both formats: keep JSON. Inside the follower folder only, when there is one.
    const inFolder = found.filter((f) => /followers_and_following\//i.test(f.path));
    const chosen = inFolder.length ? inFolder : found;
    const hasJson = chosen.some((f) => f.path.toLowerCase().endsWith(".json"));
    let format: Read["format"] = hasJson ? "json" : "html";
    for (const f of chosen) {
      const isJson = f.path.toLowerCase().endsWith(".json");
      if (hasJson && !isJson) continue;
      const text = f.load();
      lists[kindOf(f.path)!].push(...(isJson ? fromJson(text) : fromHtml(text)));
    }
    const personal = files.find((f) => PERSONAL.test(f.path));
    const name = basename(path);
    const account = (personal ? accountFrom(personal.load()) : "") || name.match(/^instagram[-_]([A-Za-z0-9._]{1,30})[-_]\d{4}/i)?.[1] || "";
    const day = name.match(/(20\d\d)-(\d\d)-(\d\d)/);
    const latest = Math.max(0, ...lists.followers.map((p) => p[1]), ...lists.following.map((p) => p[1]));
    const exportedAt = day ? Date.UTC(+day[1]!, +day[2]! - 1, +day[3]!, 12) : Math.max(latest, st.mtimeMs);
    if (!chosen.length) {
      const looks = files.some((f) => /instagram|your_instagram_activity|connections\//i.test(f.path));
      throw new Error(
        looks
          ? "This Instagram download has no follower lists in it. Ask Instagram for a new one with “Followers and following” ticked."
          : "This doesn’t look like an Instagram data download. Pick the ZIP Instagram sent you, or the folder you unzipped it into.",
      );
    }
    return { name, account, exportedAt, followers: dedupe(lists.followers), following: dedupe(lists.following), pending: dedupe(lists.pending), format };
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

function explain(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return "It isn’t there anymore.";
  if (code === "EACCES" || code === "EPERM") return "The system won’t let Stella read it.";
  if (error instanceof SyntaxError) return "One of the files in this download is damaged. Download it from Instagram again.";
  return (error as Error)?.message || String(error);
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
    if (url.pathname === "/read" && req.method === "POST") {
      try {
        const body = (await req.json()) as { path?: unknown };
        if (typeof body?.path !== "string") return Response.json({ error: "No file given." });
        return Response.json(read(body.path));
      } catch (error) {
        return Response.json({ error: explain(error) });
      }
    }
    return new Response("not found", { status: 404 });
  },
});