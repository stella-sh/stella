// Duplicate File Finder's helper: hashes files for the App, natively and streaming, so files of any size
// (videos, disk images) can be compared byte for byte and big folders go fast. It only reads: it never
// writes, moves or deletes anything. It answers only the App (x-stella-helper-token) on 127.0.0.1.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const EDGE = 64 * 1024;
const PARALLEL = 4;
const MAX_FILES = 500;

type Job = { path: string; mode: "partial" | "full" };
type Result = { hash?: string; size?: number; error?: string };

function explain(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return "It isn't there anymore";
  if (code === "EACCES" || code === "EPERM") return "The system won't let Stella read it";
  if (code === "EBUSY") return "Another program is using it";
  if (code === "EISDIR") return "It's a folder";
  return (error as Error)?.message || String(error);
}

async function hashOne(job: Job): Promise<Result> {
  try {
    if (typeof job?.path !== "string" || !isAbsolute(job.path)) return { error: "Not a full path" };
    const st = statSync(job.path);
    if (!st.isFile()) return { error: "Not a file" };
    const size = st.size;
    const file = Bun.file(job.path);
    const hasher = new Bun.CryptoHasher("sha256");
    if (job.mode === "partial" && size > EDGE * 2) {
      hasher.update(new Uint8Array(await file.slice(0, EDGE).arrayBuffer()));
      hasher.update(new Uint8Array(await file.slice(size - EDGE, size).arrayBuffer()));
    } else {
      let read = 0;
      for await (const chunk of file.stream()) {
        hasher.update(chunk);
        read += chunk.byteLength;
      }
      if (read !== size) return { error: "It changed while it was being read" };
    }
    return { hash: hasher.digest("hex"), size };
  } catch (error) {
    return { error: explain(error) };
  }
}

async function hashAll(jobs: Job[]): Promise<Result[]> {
  const out: Result[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await hashOne(jobs[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
  return out;
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
    if (url.pathname === "/hash" && req.method === "POST") {
      let body: { files?: Job[] };
      try {
        body = await req.json();
      } catch {
        return new Response("bad request", { status: 400 });
      }
      const files = Array.isArray(body?.files) ? body.files.slice(0, MAX_FILES) : [];
      return Response.json({ results: await hashAll(files) });
    }
    return new Response("not found", { status: 404 });
  },
});