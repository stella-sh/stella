import { WorkerEntrypoint } from "cloudflare:workers";
import {
  CLOUD_SAVES_ROOT,
  WORLD_SAVES_DIR,
  isTaskSaveKey,
} from "@stella/contracts/cloud-tool-home";
import { releasingStub } from "./rpc-release.js";
import type { WorldEntry } from "./world/types.js";
import { WORLD_READ_LIMIT_BYTES } from "./world/types.js";

/**
 * Earlier tasks' saves, read-only, for the filesystem a container mounts at `CLOUD_SAVES_ROOT` (`stella-saves-fs`,
 * built from `saves-fs/`): `GET /_/list?path=` lists a directory with each entry's kind, mode, modification time, size
 * and link target, and `GET /_/read?path=` serves a file's bytes by range. The host is only reachable from inside the
 * owner's own containers (an outbound intercept), so the container is the credential.
 */
export const SANDBOX_SAVES_HOST = "saves.stella.internal";

/**
 * Mounts the saves at boot; a failure leaves the folder empty and the container working. The daemon must not hold the
 * boot command's output open, or the boot waits on it forever.
 */
export const MOUNT_SAVES_SCRIPT = `set -u
mounted() { grep -qs " ${CLOUD_SAVES_ROOT} fuse.stella-saves " /proc/mounts && ls ${CLOUD_SAVES_ROOT} >/dev/null 2>&1; }
if mounted; then exit 0; fi
mkdir -p ${CLOUD_SAVES_ROOT}
chmod 0755 ${CLOUD_SAVES_ROOT}
if command -v stella-saves-fs >/dev/null; then
  setsid stella-saves-fs --url http://${SANDBOX_SAVES_HOST} --mount ${CLOUD_SAVES_ROOT} --uid 42424 --gid 42424 \\
    </dev/null >/run/stella-saves-mount.log 2>&1 &
  for _ in $(seq 1 50); do if mounted; then exit 0; fi; sleep 0.1; done
fi
# Hidden under the mount when it works; seen in its place when it doesn't, so empty never reads as "no saves".
printf '%s\\n' "Earlier tasks' saves could not be opened in this sandbox, so they are not listed here. They are still stored; a new task usually sees them." > ${CLOUD_SAVES_ROOT}/SAVES-UNAVAILABLE.txt 2>/dev/null || true
cat /run/stella-saves-mount.log >&2 2>/dev/null || true
exit 1
`;

type SavesProps = { world: string };

const LIST_PAGE = 1000;

type ListedEntry = { name: string; kind: string; mode: number; mtime: number; size: number; target?: string; sha?: string };

const listed = (entry: WorldEntry): ListedEntry => ({
  name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
  kind: entry.kind,
  mode: entry.mode,
  mtime: entry.mtime,
  size: entry.kind === "file" ? entry.size : 0,
  ...(entry.kind === "symlink" && entry.target !== undefined ? { target: entry.target } : {}),
  ...(entry.kind === "file" && entry.sha256 ? { sha: entry.sha256 } : {}),
});

/** A save-relative path from the query, or null when it could leave the saves. */
const savePath = (raw: string | null): string[] | null => {
  if (raw === null) return null;
  const segments = raw.split("/").filter(Boolean);
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.includes("\0")) return null;
  }
  if (segments[0] !== undefined && !isTaskSaveKey(segments[0])) return null;
  return segments;
};

const parseRange = (header: string | null, size: number): { start: number; end: number } | null | "invalid" => {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return "invalid";
  return { start, end };
};

const notFound = () => new Response("Not found.\n", { status: 404 });

export class SandboxSaves extends WorkerEntrypoint<Env, SavesProps> {
  async fetch(request: Request): Promise<Response> {
    const world = releasingStub(this.env.WORLDS.getByName(this.ctx.props.world));
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Earlier saves are read-only.\n", { status: 405 });
    }
    const url = new URL(request.url);
    const segments = savePath(url.searchParams.get("path"));
    if (!segments) return notFound();
    if (segments[0] !== undefined) void Promise.resolve(world.touchSave(segments[0])).catch(() => undefined);
    const stored = [WORLD_SAVES_DIR, ...segments].join("/");
    if (url.pathname === "/_/list") {
      const after = url.searchParams.get("after") ?? "";
      if (segments.length === 0) {
        const saves = await world.saves();
        const entries = saves
          .filter((save) => save.key > after)
          .sort((left, right) => (left.key < right.key ? -1 : 1))
          .map((save) => ({ name: save.key, kind: "dir", mode: 0o555, mtime: save.accessedAt, size: 0 }));
        return Response.json({ entries });
      }
      const entry = (await world.stat(stored)) as WorldEntry | null;
      if (!entry || entry.kind !== "dir") return notFound();
      const children = (await world.children(stored, LIST_PAGE, after)) as WorldEntry[];
      const entries = children.map(listed);
      return Response.json({
        entries,
        ...(children.length === LIST_PAGE ? { next: entries[entries.length - 1]!.name } : {}),
      });
    }
    if (url.pathname !== "/_/read" || segments.length < 2) return notFound();
    const entry = (await world.stat(stored)) as WorldEntry | null;
    if (!entry || entry.kind !== "file") return notFound();
    // The mount pins each open file to the version it listed; another version is a conflict, never mixed in.
    const pinned = url.searchParams.get("sha") || undefined;
    if (pinned !== undefined && entry.sha256 !== pinned) return new Response(null, { status: 409 });
    const range = parseRange(request.headers.get("range"), entry.size);
    if (range === "invalid") {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${entry.size}` } });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? entry.size - 1;
    const headers = new Headers({
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      "content-length": String(Math.max(0, end - start + 1)),
      ...(range ? { "content-range": `bytes ${start}-${end}/${entry.size}` } : {}),
    });
    if (method === "HEAD" || entry.size === 0) {
      return new Response(null, { status: range ? 206 : 200, headers });
    }
    let offset = start;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset > end) {
          controller.close();
          return;
        }
        const length = Math.min(WORLD_READ_LIMIT_BYTES, end - offset + 1);
        const bytes = (await world.readFile(stored, { offset, length, sha256: entry.sha256 })) as Uint8Array | null;
        if (!bytes || bytes.byteLength === 0) {
          controller.error(new Error(`${CLOUD_SAVES_ROOT}/${segments.join("/")} changed while it was read.`));
          return;
        }
        offset += bytes.byteLength;
        controller.enqueue(bytes);
      },
    });
    return new Response(body, { status: range ? 206 : 200, headers });
  }
}
