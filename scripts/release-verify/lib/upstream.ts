// The release history and the update source the rig's installs fetch from.
//
// Real installs fetch `stella-upstream` from Cloudflare Artifacts (prod namespace stella-app-prod) with a read token from
// the backend's public bootstrap. The rig keeps one local mirror of that repo (fetched from real Artifacts, read-only),
// and gives each install its own small bare "served" repo on top of it whose refs/heads/rune is whatever that step of
// the scenario needs (the release three back, then the candidate, …). Installs reach it through a url.insteadOf in their
// private HOME's .gitconfig, so the install's own remote URL, namespace and release-signature checks stay the real ones.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { must, sh } from "./rig.ts";

export const PROD_BACKEND = "https://stella-v2-cloud-builder-prod.fromyou.workers.dev";
const ARTIFACTS_GIT = "https://f34b91c9c7dc22f0aef0ba855a9f026f.artifacts.cloudflare.net/git";
/** The real upstream a published install fetches (namespace stella-app-prod), and the one a rehearsal release's install
 *  finds through the stand-in's bootstrap (stella-app-rvtest): both reach the install's served repo (routeInstall). */
export const ARTIFACTS_PROD = `${ARTIFACTS_GIT}/stella-app-prod/upstream.git`;
export const ARTIFACTS_RVTEST = `${ARTIFACTS_GIT}/stella-app-rvtest/upstream.git`;

/** A local directory as a git URL: file:///C:/… on Windows (so git.exe reads insteadOf and remotes cleanly). */
export const fileUrl = (dir: string) => (process.platform === "win32" ? `file:///${dir.replace(/\\/g, "/")}` : `file://${dir}`);
export const NOTES = "refs/notes/stella-release";

export type Access = { remote: string; token: string };

/** The public bootstrap every signed-out launcher and desktop calls: the upstream URL and a short-lived read token. */
export async function bootstrap(backend = PROD_BACKEND): Promise<Access> {
  // The backend answers a retryable 503 while Artifacts blinks (as launchers see it); retry as they do.
  let r: Response | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 3_000 * attempt));
    r = await fetch(`${backend}/api/app-source/bootstrap?staged=1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    if (r && (r.ok || r.status < 500)) break;
  }
  if (!r?.ok) throw new Error(`bootstrap ${r?.status ?? "unreachable"}`);
  const j = (await r.json()) as { upstream?: Access };
  if (!j.upstream?.remote || !j.upstream.token) throw new Error("bootstrap gave no upstream");
  return j.upstream;
}

/** Git config through the environment, as the app does (remoteEnv in app-source-service.ts): the token stays out of argv. */
export function authEnv(token: string, protocol: "1" | "2"): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`, GIT_CONFIG_KEY_1: "protocol.version", GIT_CONFIG_VALUE_1: protocol, GIT_TERMINAL_PROMPT: "0" };
}

export type Release = { n: string; major: number; commit: string; date: string };

/** Published releases on `ref`, newest first (one per number: the newest commit carrying `Stella-Release: <n>`). */
export function releases(gitDir: string, ref: string): Release[] {
  const out = must("git", ["--git-dir", gitDir, "log", "--first-parent", "--format=%H%x09%cI%x09%(trailers:key=Stella-Release,valueonly,separator=)", ref]);
  const seen = new Set<string>();
  const list: Release[] = [];
  for (const line of out.split("\n")) {
    const [commit, date, n] = line.split("\t");
    if (!commit || !n?.trim() || seen.has(n.trim())) continue;
    seen.add(n.trim());
    list.push({ n: n.trim(), major: Number.parseInt(n, 10), commit, date: date ?? "" });
  }
  return list;
}

/** The release `back` majors before `n` (N-3 of 104 is 101; of several builds of 101, the last one published). */
export function releaseBack(list: Release[], n: number, back: number) {
  return list.find((r) => r.major === n - back);
}

export function resolveRelease(list: Release[], want: string): Release | undefined {
  return list.find((r) => r.n === want) ?? list.find((r) => r.commit.startsWith(want));
}

/**
 * The rig's local copy of the real upstream: every branch, the staged refs and the release notes, fetched from real
 * Artifacts (read-only; the same token a fresh install gets). Reused and topped up between runs.
 */
export async function syncMirror(dir: string, log: (s: string) => void) {
  if (!existsSync(path.join(dir, "HEAD"))) must("git", ["init", "-q", "--bare", dir]);
  const access = await bootstrap();
  const t0 = Date.now();
  const r = sh("git", ["--git-dir", dir, "fetch", "--quiet", "--no-tags", access.remote, "+refs/heads/*:refs/heads/*", "+refs/stella/staged/*:refs/stella/staged/*", `+${NOTES}*:${NOTES}*`], { env: authEnv(access.token, "1"), timeoutMs: 15 * 60_000 });
  if (r.code !== 0) throw new Error(`mirror fetch from Artifacts failed: ${r.stderr.slice(-600)}`);
  log(`mirror: fetched the real upstream in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return access.remote;
}

export function refOf(gitDir: string, ref: string) {
  return sh("git", ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).stdout.trim();
}

export type Served = { dir: string; url: string };

/**
 * A bare repo one install fetches from: objects borrowed from the mirror (alternates), refs/heads/main as published,
 * refs/heads/rune = `rune`, and the release notes only when `signed` (an unsigned candidate must look unsigned
 * everywhere, or a signed older release would have engaged the install's release ratchet).
 */
export function makeServed(mirror: string, dir: string, rune: string, signed: boolean, more: string[] = []): Served {
  rmSync(dir, { recursive: true, force: true });
  must("git", ["init", "-q", "--bare", dir]);
  writeFileSync(path.join(dir, "objects/info/alternates"), [mirror, ...more].map((g) => path.join(g, "objects")).join("\n") + "\n");
  const main = refOf(mirror, "refs/heads/main");
  if (main) must("git", ["--git-dir", dir, "update-ref", "refs/heads/main", main]);
  must("git", ["--git-dir", dir, "update-ref", "refs/heads/rune", rune]);
  must("git", ["--git-dir", dir, "symbolic-ref", "HEAD", "refs/heads/main"]);
  if (signed) {
    const notes = must("git", ["--git-dir", more[0] ?? mirror, "for-each-ref", "--format=%(refname) %(objectname)", `${NOTES}*`]).trim();
    for (const line of notes.split("\n").filter(Boolean)) {
      const [name, sha] = line.split(" ");
      must("git", ["--git-dir", dir, "update-ref", name!, sha!]);
    }
  }
  return { dir, url: fileUrl(dir) };
}

/** Moves what the served repo offers as the upstream branch (a release being published, from the install's view). */
export function serveRune(s: Served, commit: string) {
  must("git", ["--git-dir", s.dir, "update-ref", "refs/heads/rune", commit]);
}

/** Points an install's HOME at a served repo instead of real Artifacts (all git it runs reads $HOME/.gitconfig): the
 *  upstream named, and both namespaces' (whichever the install found through its bootstrap, prod or the rehearsal's). */
export function routeInstall(home: string, artifactsUrl: string, s: Served) {
  mkdirSync(home, { recursive: true });
  const from = [...new Set([artifactsUrl, ARTIFACTS_PROD, ARTIFACTS_RVTEST])];
  writeFileSync(path.join(home, ".gitconfig"), [`[url "${s.url}"]`, ...from.map((u) => `\tinsteadOf = ${u}`), "[protocol \"file\"]", "\tallow = always", ""].join("\n"));
}