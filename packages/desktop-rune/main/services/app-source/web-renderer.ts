import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WEB_RENDERER_UPLOAD_PREFIX } from "@stella/contracts/backend/app-source";
import { git, gitRaw, run } from "@stella/node-shared/app-source/git.js";

export type WebRendererDeps = {
  getBackendUrl: () => string | null;
  getAuthToken: () => Promise<string | null>;
  log: (event: string, data: Record<string, unknown>) => void;
};

const SHARED_INPUTS = ["packages/contracts/", "packages/theme/", "bun.lock"];
const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
/** The renderer kind (its uploaded ref) the backend last recorded for this checkout, so a desktop that changes engine uploads its own build even when HEAD hasn't moved. */
const LAST_KIND_KEY = "stella.webRendererKind";

// The Rune UI's web build of a tree, served under an id of its own (the backend treats renderer ids as immutable).
const RENDERER = {
  inputs: [...SHARED_INPUTS, "packages/desktop-rune/", ":(exclude)packages/desktop-rune/engine/"],
  uploadedRef: "refs/stella/web-renderer-rune",
  buildScript: "packages/desktop-rune/web/build.ts",
  rendererId: (treeSha: string) => createHash("sha1").update(`stella-rune-web\0${treeSha}`).digest("hex"),
};
// Where a checkout recorded its last desktop-ui web build, before the web renderer was the Rune UI's.
const DESKTOP_UI_UPLOADED_REF = "refs/stella/web-renderer";

export const tarDirectory = (root: string): Buffer => {
  const blocks: Buffer[] = [];
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parent = entry.parentPath ?? root;
    const rel = path.relative(root, path.join(parent, entry.name)).replace(/\\/g, "/");
    names.push(rel);
  }
  names.sort();
  for (const name of names) {
    const body = fs.readFileSync(path.join(root, name));
    const header = Buffer.alloc(512);
    const split = Buffer.byteLength(name) <= 100 ? -1 : name.lastIndexOf("/");
    const [prefix, base] = split < 0 ? ["", name] : [name.slice(0, split), name.slice(split + 1)];
    if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) {
      throw new Error(`Path too long for the renderer archive: ${name}`);
    }
    const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
    header.write(base, 0);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(body.byteLength, 12), 124);
    header.write(octal(0, 12), 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(prefix, 345);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.byteLength % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
};

const uploadOnce = async (cwd: string, deps: WebRendererDeps) => {
  const kind = RENDERER;
  const otherRef = DESKTOP_UI_UPLOADED_REF;
  const [head, cfgRes, refsRes] = await Promise.all([
    git(cwd, ["rev-parse", "HEAD"]),
    gitRaw(cwd, ["config", "--get", LAST_KIND_KEY]),
    gitRaw(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)",
      kind.uploadedRef,
      otherRef,
      UPSTREAM_REF,
    ]),
  ]);
  const refMap = new Map<string, string>();
  if (refsRes.code === 0) {
    for (const line of refsRes.stdout.split("\n")) {
      if (!line) continue;
      const [refname = "", oid = ""] = line.split("\0");
      if (refname && oid) refMap.set(refname, oid);
    }
  }
  const lastKind = cfgRes.stdout.trim() || (refMap.has(otherRef) ? otherRef : null);
  const switched = lastKind !== null && lastKind !== kind.uploadedRef;
  const base = refMap.get(kind.uploadedRef) ?? refMap.get(UPSTREAM_REF) ?? null;
  if (base && !switched) {
    if (base === head) return;
    const changed = await git(cwd, ["diff", "--name-only", base, head, "--", ...kind.inputs]);
    if (!changed) return;
  }
  const baseUrl = deps.getBackendUrl()?.replace(/\/+$/, "");
  const token = await deps.getAuthToken();
  if (!baseUrl || !token) return;
  const treeSha = await git(cwd, ["rev-parse", "HEAD^{tree}"]);
  const rendererId = kind.rendererId(treeSha);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stella-web-renderer-"));
  const startedAt = Date.now();
  try {
    const bun = process.env.STELLA_BUN_PATH?.trim() || "bun";
    const build = await run(bun, [kind.buildScript, "--out", outDir], { cwd, timeoutMs: 10 * 60_000 });
    if (build.code !== 0) {
      throw new Error(`The browser renderer didn't build: ${(build.stderr || build.stdout).trim().slice(-400)}`);
    }
    const archive = tarDirectory(outDir);
    const response = await fetch(`${baseUrl}${WEB_RENDERER_UPLOAD_PREFIX}${rendererId}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-tar" },
      body: new Uint8Array(archive),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!response.ok) {
      throw new Error(`The browser renderer upload failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
    await git(cwd, ["update-ref", kind.uploadedRef, head]);
    await git(cwd, ["config", LAST_KIND_KEY, kind.uploadedRef]);
    deps.log("app-source.web-renderer-uploaded", {
      kind: kind.uploadedRef,
      treeSha,
      rendererId,
      bytes: archive.byteLength,
      ms: Date.now() - startedAt,
    });
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
};

const inFlight = new Map<string, { running: Promise<void>; again: boolean }>();

export const buildAndUploadWebRenderer = (cwd: string, deps: WebRendererDeps): Promise<void> => {
  const current = inFlight.get(cwd);
  if (current) {
    current.again = true;
    return current.running;
  }
  const entry = { running: Promise.resolve(), again: false };
  entry.running = (async () => {
    try {
      do {
        entry.again = false;
        await uploadOnce(cwd, deps);
      } while (entry.again);
    } finally {
      inFlight.delete(cwd);
    }
  })();
  inFlight.set(cwd, entry);
  return entry.running;
};
