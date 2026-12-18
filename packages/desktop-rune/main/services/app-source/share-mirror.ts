import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  APP_SOURCE_SHARE_PATH,
  APP_SOURCE_SHARE_SERVED_HEADER,
  type AppSourceShareManifest,
} from "@stella/contracts/backend/app-source";
import { git, gitRaw } from "@stella/node-shared/app-source/git.js";

/**
 * An account's share as a git remote on this computer. The share itself is in R2 (app-source-share.ts on the server):
 * bundles of only what upstream doesn't have, and a manifest of refs. Here it is a bare repo beside the checkout's
 * .git whose objects come from the checkout (alternates), so the fork code fetches from and pushes to it like any
 * remote: `sync` makes its refs exactly the share's, `publish` sends what a push changed. A fork copies all of
 * upstream's history into every account (87-333 MB each in production); the share holds only the person's own work
 * (79 KB for the median account, 48 MB for the largest).
 */
const STATE_FILE = "stella-share.json";
const COMPACT_AFTER_SEGMENTS = 16;
const SHARED_REFS = ["refs/heads/", "refs/tags/"] as const;
/** Upstream's branch as last fetched into the mirror: keeps the releases parts build on (not shared). */
const UPSTREAM_TIP_REF = "refs/stella/upstream-tip";

type State = { gen: number; refs: Record<string, string> };

export class ShareMoved extends Error {
  constructor(readonly gen: number) {
    super("Another computer shared changes first; syncing again.");
  }
}

export class ShareUnsupported extends Error {}

/** A part of the share needs commits upstream no longer serves; a computer that can still read it repairs it (heal). */
export class ShareUnreadable extends Error {
  constructor(readonly missing: string[]) {
    super("Part of your shared changes builds on a release Stella no longer serves; another of your computers will repair it.");
  }
}

/** Where the account's computers get Stella's releases: the same upstream every fresh install clones. */
export type ShareUpstream = { remote: string; env: NodeJS.ProcessEnv; branch: string };

type Options = {
  /** The account this mirror holds: one mirror per account, so a computer that changes account never mixes the two. */
  owner: string;
  cwd: string;
  commonDir: string;
  baseUrl: string;
  token: () => Promise<string | null>;
  /**
   * Upstream as it is now. Only history reachable from what it serves right now stays out of the share: a release
   * this computer merged but upstream has since withdrawn goes into the share, or no other computer could read it.
   */
  upstream: () => Promise<ShareUpstream | null>;
  log: (event: string, fields: Record<string, unknown>) => void;
};

export class ShareMirror {
  readonly dir: string;
  private readonly stateFile: string;

  constructor(private readonly options: Options) {
    this.dir = path.join(options.commonDir, `stella-share-${createHash("sha256").update(options.owner).digest("hex").slice(0, 16)}.git`);
    this.stateFile = path.join(this.dir, STATE_FILE);
  }

  private url(rest = "") {
    return `${this.options.baseUrl.replace(/\/+$/, "")}${APP_SOURCE_SHARE_PATH}${rest}`;
  }

  private async request(rest: string, init: RequestInit = {}) {
    const token = await this.options.token();
    if (!token) throw new Error("Sign in to share your changes.");
    const response = await fetch(this.url(rest), {
      ...init,
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!response.headers.get(APP_SOURCE_SHARE_SERVED_HEADER)) {
      throw new ShareUnsupported("This Stella server keeps forks, not shares.");
    }
    return response;
  }

  private mirrorGit(args: string[], options: Parameters<typeof gitRaw>[2] = {}) {
    return gitRaw(this.options.cwd, [`--git-dir=${this.dir}`, ...args], options);
  }

  private async ensureDir() {
    if (await fs.stat(path.join(this.dir, "HEAD")).then(() => true, () => false)) return;
    await git(this.options.cwd, ["init", "--quiet", "--bare", this.dir]);
    await fs.mkdir(path.join(this.dir, "objects", "info"), { recursive: true });
    await fs.writeFile(path.join(this.dir, "objects", "info", "alternates"), `${path.join(this.options.commonDir, "objects")}\n`);
  }

  private async readState(): Promise<State> {
    try {
      const state = JSON.parse(await fs.readFile(this.stateFile, "utf8")) as State;
      if (Number.isInteger(state.gen) && state.refs && typeof state.refs === "object") return state;
    } catch {}
    return { gen: 0, refs: {} };
  }

  private async writeState(state: State) {
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(state));
    await fs.rename(temp, this.stateFile);
  }

  /** The share's manifest; throws ShareUnsupported on a server without shares. */
  async manifest(): Promise<AppSourceShareManifest> {
    const response = await this.request("");
    if (!response.ok) throw new Error(`The share couldn't be read (${response.status}).`);
    return (await response.json()) as AppSourceShareManifest;
  }

  /** Refs under refs/heads and refs/tags in the mirror. */
  private async localRefs(): Promise<Record<string, string>> {
    const listed = await this.mirrorGit(["for-each-ref", "--format=%(refname) %(objectname)", ...SHARED_REFS]);
    const refs: Record<string, string> = {};
    for (const line of listed.stdout.split("\n")) {
      const [name, sha] = line.split(" ");
      if (name && sha) refs[name] = sha;
    }
    return refs;
  }

  private async setRefs(want: Record<string, string>) {
    const have = await this.localRefs();
    const lines: string[] = [];
    for (const name of Object.keys(have)) if (!(name in want)) lines.push(`delete ${name}`);
    for (const [name, sha] of Object.entries(want)) if (have[name] !== sha) lines.push(`update ${name} ${sha}`);
    if (lines.length) await git(this.options.cwd, [`--git-dir=${this.dir}`, "update-ref", "--stdin"], { input: `${lines.join("\n")}\n` });
  }

  /**
   * Makes the mirror exactly the share: segments this computer lacks are unbundled (their prerequisites are upstream
   * commits or earlier segments), refs set to the manifest's. What a push left here unsent is dropped, so the normal
   * sync sees the share as it is and pushes again.
   */
  async sync(manifest?: AppSourceShareManifest): Promise<AppSourceShareManifest> {
    await this.ensureDir();
    const current = manifest ?? (await this.manifest());
    const state = await this.readState();
    const known = new Set(state.gen <= current.gen ? current.segments.filter((s) => s.gen <= state.gen).map((s) => s.gen) : []);
    for (const segment of current.segments) {
      if (known.has(segment.gen) && (await this.hasAll(current.refs))) continue;
      const response = await this.request(`/${segment.gen}-${segment.id}.bundle`);
      if (!response.ok) throw new Error(`Part ${segment.gen} of the share couldn't be read (${response.status}).`);
      const file = path.join(this.dir, `incoming-${segment.gen}.bundle`);
      await fs.writeFile(file, new Uint8Array(await response.arrayBuffer()));
      try {
        await this.ensurePrerequisites(file);
        await git(this.options.cwd, [`--git-dir=${this.dir}`, "bundle", "unbundle", file], { timeoutMs: 5 * 60_000 });
      } finally {
        await fs.rm(file, { force: true });
      }
    }
    await this.setRefs(current.refs);
    await this.writeState({ gen: current.gen, refs: current.refs });
    return current;
  }

  private async missing(shas: readonly string[]): Promise<string[]> {
    if (shas.length === 0) return [];
    const checked = await this.mirrorGit(["cat-file", "--batch-check"], { input: `${shas.join("\n")}\n` });
    if (checked.code !== 0) return [...shas];
    return checked.stdout.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]!);
  }

  /** Commits a bundle builds on: its header's "-<sha>" lines, up to the blank line. */
  private async prerequisites(file: string): Promise<string[]> {
    const handle = await fs.open(file, "r");
    try {
      const head = Buffer.alloc(1 << 20);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const text = head.subarray(0, bytesRead).toString("latin1");
      const end = text.indexOf("\n\n");
      return (end < 0 ? text : text.slice(0, end)).split("\n").filter((line) => line.startsWith("-")).map((line) => line.slice(1, 65).split(" ")[0]!);
    } finally {
      await handle.close();
    }
  }

  /**
   * Gets these commits from upstream into the mirror (so a gc of the checkout never drops them): upstream's current
   * branch first, which holds every release still served, then by id whatever is left (servers may refuse ids that
   * aren't a branch tip).
   */
  private async fetchFromUpstream(shas: readonly string[]): Promise<void> {
    if (shas.length === 0) return;
    const upstream = await this.options.upstream();
    if (!upstream) return;
    const fetch = (what: string[]) =>
      gitRaw(this.options.cwd, [`--git-dir=${this.dir}`, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", upstream.remote, ...what], {
        env: upstream.env,
        timeoutMs: 5 * 60_000,
      });
    const branch = await fetch([`+refs/heads/${upstream.branch}:${UPSTREAM_TIP_REF}`]);
    let left = await this.missing(shas);
    if (left.length === 0) return;
    const byId = await fetch(left);
    left = await this.missing(left);
    if (left.length > 0) {
      this.options.log("app-source.share-upstream-fetch-failed", { commits: left.length, message: (byId.stderr || branch.stderr).trim().slice(-200) });
    }
  }

  /**
   * A part written on a newer upstream than this computer has (normal while releases go out in waves) builds on
   * commits this computer lacks: they come from upstream by id. Only when upstream no longer has them is the part
   * unreadable here, until a computer that can read it repairs the share.
   */
  private async ensurePrerequisites(file: string) {
    let missing = await this.missing(await this.prerequisites(file));
    if (missing.length === 0) return;
    await this.fetchFromUpstream(missing);
    missing = await this.missing(missing);
    if (missing.length > 0) {
      this.options.log("app-source.share-unreadable", { missing: missing.map((sha) => sha.slice(0, 12)) });
      throw new ShareUnreadable(missing);
    }
  }

  /** The tip upstream serves right now for the followed branch, present in this mirror (fetched if not). */
  private async liveTips(): Promise<string[]> {
    const upstream = await this.options.upstream();
    if (!upstream) throw new Error("Stella's upstream isn't reachable to share against.");
    const listed = await gitRaw(this.options.cwd, ["ls-remote", "--", upstream.remote, `refs/heads/${upstream.branch}`], { env: upstream.env, timeoutMs: 60_000 });
    if (listed.code !== 0) throw new Error(`Stella's upstream couldn't be read (${listed.stderr.trim().slice(-200)}).`);
    const tips = [...new Set(listed.stdout.split("\n").map((line) => line.split("\t")[0]!).filter((sha) => /^[0-9a-f]{40,64}$/.test(sha)))];
    if (tips.length === 0) throw new Error(`Stella's upstream has no ${upstream.branch} branch.`);
    await this.fetchFromUpstream(await this.missing(tips));
    const missing = await this.missing(tips);
    if (missing.length > 0) throw new Error("Stella's current release couldn't be fetched.");
    return tips;
  }

  private async isAncestorOfAny(commit: string, tips: readonly string[]) {
    for (const tip of tips) {
      const checked = await this.mirrorGit(["merge-base", "--is-ancestor", commit, tip]);
      if (checked.code === 0) return true;
    }
    return false;
  }

  /**
   * Repairs a share whose parts build on releases upstream has since withdrawn: rewritten as one part against what
   * upstream serves now. Only a computer that read every part can do it (call after sync).
   */
  async heal(device: string): Promise<boolean> {
    const manifest = await this.manifest();
    const bases = [...new Set(manifest.segments.flatMap((segment) => segment.base ?? []))];
    const key = `${manifest.gen}:${bases.join(",")}`;
    if (bases.length === 0 || this.healthy === key) return false;
    const tips = await this.liveTips();
    const withdrawn: string[] = [];
    for (const base of bases) if (!(await this.isAncestorOfAny(base, tips))) withdrawn.push(base);
    if (withdrawn.length === 0) {
      this.healthy = key;
      return false;
    }
    this.options.log("app-source.share-heal", { withdrawn: withdrawn.map((sha) => sha.slice(0, 12)) });
    try {
      return await this.publish(device, { compact: true });
    } catch (error) {
      if (error instanceof ShareMoved) return false;
      throw error;
    }
  }

  private healthy: string | null = null;

  private async hasAll(refs: Record<string, string>) {
    const shas = [...new Set(Object.values(refs))];
    if (shas.length === 0) return true;
    const checked = await this.mirrorGit(["cat-file", "--batch-check"], { input: `${shas.join("\n")}\n` });
    return checked.code === 0 && !checked.stdout.includes(" missing");
  }

  /** Starts an empty share from this computer's upstream version, as a new fork starts from upstream. */
  async seed(branch: string, upstreamTip: string) {
    await this.ensureDir();
    const state = await this.readState();
    if (Object.keys(state.refs).length > 0) return;
    await this.setRefs({ [`refs/heads/${branch}`]: upstreamTip });
  }

  /**
   * Sends what pushes to the mirror changed since the share's generation this computer last saw. Throws ShareMoved
   * when another computer shared first: the mirror is then synced back to the share and the caller's push counts as
   * not made.
   */
  async publish(device: string, options: { compact?: boolean } = {}): Promise<boolean> {
    const state = await this.readState();
    const refs = await this.localRefs();
    const same =
      Object.keys(refs).length === Object.keys(state.refs).length &&
      Object.entries(refs).every(([name, sha]) => state.refs[name] === sha);
    if (same && !options.compact) return false;
    const compact = options.compact || (await this.manifest().then((m) => m.segments.length, () => 0)) >= COMPACT_AFTER_SEGMENTS;
    // Left out: what upstream serves now (a fresh install has it), and earlier parts of the share (read first).
    const base = await this.liveTips();
    const excluded = new Set(base);
    if (!compact) for (const sha of Object.values(state.refs)) excluded.add(sha);
    const file = path.join(this.dir, `outgoing-${process.pid}.bundle`);
    // Ref names, not bare ids: a bundle lists the refs it carries, and one with none is "empty".
    const made = await this.mirrorGit(["bundle", "create", file, "--stdin"], {
      input: `${[...Object.keys(refs), ...[...excluded].map((sha) => `^${sha}`)].join("\n")}\n`,
      timeoutMs: 5 * 60_000,
    });
    // "Refusing to create empty bundle": refs moved only to commits the share already has.
    const body = made.code === 0 ? new Uint8Array(await fs.readFile(file)) : new Uint8Array();
    await fs.rm(file, { force: true });
    if (made.code !== 0 && !/empty bundle/i.test(made.stderr)) throw new Error(made.stderr.trim() || "git bundle failed");
    // Refs go in the body (one JSON line, then the bundle): an account with thousands of change tags outgrows a header.
    const head = new TextEncoder().encode(`${JSON.stringify({ refs, base })}\n`);
    const payload = new Uint8Array(head.byteLength + body.byteLength);
    payload.set(head);
    payload.set(body, head.byteLength);
    const response = await this.request(`?base=${state.gen}${compact ? "&replace=1" : ""}`, {
      method: "POST",
      headers: { "content-type": "application/x-stella-share", "x-stella-device": encodeURIComponent(device) },
      body: payload,
    });
    if (response.status === 409) {
      const { gen } = (await response.json().catch(() => ({ gen: -1 }))) as { gen: number };
      this.options.log("app-source.share-moved", { base: state.gen, now: gen });
      await this.sync();
      throw new ShareMoved(gen);
    }
    if (!response.ok) throw new Error(`Your changes couldn't be shared (${response.status}).`);
    const { gen } = (await response.json()) as { gen: number };
    await this.writeState({ gen, refs });
    this.options.log("app-source.share-published", { gen, bytes: body.byteLength, refs: Object.keys(refs).length, compact });
    return true;
  }

  /**
   * Makes the share's refs under `replaced` exactly the account's fork as this computer last fetched it (accounts that
   * still have one); refs elsewhere in the share (update results another computer shared) stay.
   */
  async copyFork(refs: Record<string, string>, replaced: readonly string[], device: string): Promise<boolean> {
    await this.sync();
    const kept = Object.entries(await this.localRefs()).filter(([name]) => !replaced.some((prefix) => name.startsWith(prefix)));
    await this.setRefs({ ...Object.fromEntries(kept), ...refs });
    try {
      return await this.publish(device);
    } catch (error) {
      if (error instanceof ShareMoved) return false;
      throw error;
    }
  }
}