// A stand-in for the one backend call that decides what a fresh install gets: the public bootstrap. It answers with the
// real prod upstream (remote + read token, fetched from prod) and the app-bundle manifest the scenario wants (a published
// release's own signed manifest, or a local one for a candidate), and passes every other request, websockets included,
// through to the real prod backend, so sign-in state, the release channel and Starter AI replies are the real ones.
// It also serves local files (manifests, bundle archives) to the launcher over http, as dl.stella.sh would.
import { existsSync, appendFileSync } from "node:fs";
import path from "node:path";
import { bootstrap, PROD_BACKEND } from "./upstream.ts";
import { RV_NAMESPACE } from "./rehearsal.ts";

/** The upstream a bootstrap offers with `manifest`: prod's, or for a rehearsal release (a manifest in the
 *  stella-app-rvtest namespace) the same upstream in that namespace, so the install finds its namespace the way a real
 *  fresh install does (from the bootstrap's remote, recorded in app-release-state), never from a test setting. */
export function upstreamFor(remote: string, manifest: string) {
  return manifest.includes(`/app-bundles/${RV_NAMESPACE}/`) ? remote.replace("/stella-app-prod/upstream.git", `/${RV_NAMESPACE}/upstream.git`) : remote;
}

type Pipe = { target: string; protocols: string[]; upstream?: WebSocket; queued: (string | ArrayBuffer | Uint8Array)[] };

export type StandIn = { url: string; port: number; setManifest(url: string): void; stop(): void; files: string };

export async function startStandIn(opts: { port: number; files: string; log: string; backend?: string }): Promise<StandIn> {
  const backend = opts.backend ?? PROD_BACKEND;
  let manifest = "";
  let access = await bootstrap(backend);
  let accessAt = Date.now();
  const note = (line: string) => appendFileSync(opts.log, `${new Date().toISOString()} ${line}\n`);
  const server = Bun.serve<Pipe, never>({
    port: opts.port,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    websocket: {
      open(ws) {
        const up = new WebSocket(ws.data.target, ws.data.protocols);
        up.binaryType = "arraybuffer";
        ws.data.upstream = up;
        up.onopen = () => {
          for (const m of ws.data.queued) up.send(m);
          ws.data.queued = [];
        };
        up.onmessage = (event) => ws.send(event.data as string | ArrayBuffer);
        up.onclose = (event) => ws.close(event.code === 1005 || event.code === 1006 ? 1000 : event.code, event.reason);
        up.onerror = () => ws.close(1011, "upstream error");
      },
      message(ws, message) {
        const up = ws.data.upstream;
        if (up && up.readyState === WebSocket.OPEN) up.send(message);
        else ws.data.queued.push(message);
      },
      close(ws) {
        ws.data.upstream?.close();
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
        note(`ws ${url.pathname}`);
        const ok = srv.upgrade(req, { data: { target: backend.replace(/^http/, "ws") + url.pathname + url.search, protocols, queued: [] }, headers: protocols.length ? { "Sec-WebSocket-Protocol": protocols[0]! } : {} });
        return ok ? undefined : new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname.startsWith("/rv/files/")) {
        const rel = decodeURIComponent(url.pathname.slice("/rv/files/".length));
        if (rel.includes("..")) return new Response("no", { status: 400 });
        const file = path.join(opts.files, rel);
        note(`file ${rel} ${existsSync(file) ? 200 : 404}`);
        return existsSync(file) ? new Response(Bun.file(file)) : new Response("not found", { status: 404 });
      }
      if (url.pathname === "/api/app-source/bootstrap") {
        if (Date.now() - accessAt > 10 * 60_000) {
          access = await bootstrap(backend);
          accessAt = Date.now();
        }
        note(`bootstrap -> manifest ${manifest || "(none)"}`);
        const bundle = manifest ? { manifest } : undefined;
        return Response.json({ upstream: { ...access, remote: upstreamFor(access.remote, manifest), expiresAt: Date.now() + 3600_000 }, ...(bundle ? { bundle, channels: { rune: { bundle } } } : {}) });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.set("accept-encoding", "identity");
      try {
        const res = await fetch(backend + url.pathname + url.search, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(), redirect: "manual" });
        if (!url.pathname.startsWith("/api/stella/prompts")) note(`${req.method} ${url.pathname} ${res.status}`);
        const out = new Headers(res.headers);
        out.delete("content-encoding");
        out.delete("content-length");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
      } catch (error) {
        note(`${req.method} ${url.pathname} 502 ${error}`);
        return new Response(String(error), { status: 502 });
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port!,
    files: opts.files,
    setManifest(u: string) {
      manifest = u;
    },
    stop() {
      server.stop(true);
    },
  };
}