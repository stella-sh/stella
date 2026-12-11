import { PLAN_CATALOG, normalizeBillingPlan } from "@stella/contracts/billing-plans";

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  SLACK_PREVIEW_ACCESS_DEFAULT,
  SLACK_PREVIEW_TTL_DAYS_CHOICES,
  SLACK_PREVIEW_TTL_DAYS_DEFAULT,
  type SlackPreviewAccess,
  type SlackWorkspacePreviews,
} from "@stella/contracts/slack-workspace";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import type { ExecutionSession } from "../sandbox-client.js";
import { ownerGateStub } from "../rpc-release.js";
import { slackTry } from "./api.js";
import { SLACK_PATHS, slackPublicOrigin, slackSecret } from "./config.js";
import { KEY_PREFIX, cleanPath, decodePath, extensionOf, previewBucket, servingHeaders } from "./preview-helpers.js";
export { KEY_PREFIX, cleanPath, decodePath, extensionOf, previewBucket, servingHeaders };
import { signToken, verifyToken, type TokenKind } from "./signed-token.js";
import { loadInstallation } from "./store.js";
import { meteredCapture } from "../browser-billing.js";
import { hostingPause, pausedHostingPage, recordHosting, type HostingSku } from "../hosting-meter.js";
import { resolveConversationRepo } from "./repos.js";
import { isSlackConversationId } from "./workspace.js";
import { conversationAllowsHost } from "./environment.js";
import publishScript from "./stella-publish.cjs.txt";
import shotScript from "./stella-shot.cjs.txt";
import {
  WORKER_CODE,
  WORKER_MANIFEST,
  destroyPreviewData,
  parseWorkerManifest,
  serveWorkerPreview,
} from "./preview-worker.js";

export const SLACK_PREVIEWS_PATH = "/api/slack/previews";
const SIGNIN_PATH = `${SLACK_PREVIEWS_PATH}/signin`;
const SIGNIN_DM_PATH = `${SLACK_PREVIEWS_PATH}/signin/dm`;
/** A subdirectory of the Slack app's registered redirect URL, so no app change is needed. */
const OIDC_CALLBACK_PATH = `${SLACK_PATHS.oauthCallback}/preview`;
const DAY_MS = 24 * 60 * 60_000;
const MB = 1024 * 1024;
export const MAX_PREVIEW_BYTES = 400 * MB;
const MAX_FILE_BYTES = 25 * MB;
const MAX_CODE_BYTES = 48 * MB;
const MAX_UPLOAD_BYTES = 95 * MB;
const MAX_FILES = 20_000;
const MAX_LIVE_PREVIEWS = 500;
const quotaBytes = (audience: ManagedModelAudience): number =>
  PLAN_CATALOG[normalizeBillingPlan(audience)].limits.crewPreviewBytes;

const PUBLISH: TokenKind = { prefix: "sp1", domain: "stella.slack-preview-publish.v1" };
const SIGNIN_STATE: TokenKind = { prefix: "ss1", domain: "stella.slack-preview-signin.v1" };
const GRANT: TokenKind = { prefix: "sg1", domain: "stella.slack-preview-grant.v1" };
const VIEW: TokenKind = { prefix: "sv1", domain: "stella.slack-preview-view.v1" };
const MEMBER: TokenKind = { prefix: "sm1", domain: "stella.slack-preview-member.v1" };
const DM_LINK: TokenKind = { prefix: "sd1", domain: "stella.slack-preview-dm-link.v1" };
const DM_LINK_TTL_MS = 15 * 60_000;

const PUBLISH_TTL_MS = 12 * 60 * 60_000;
const VIEW_TTL_MS = 7 * DAY_MS;
const MEMBER_TTL_MS = 30 * DAY_MS;
const VIEW_COOKIE = "__Host-stella_preview_view";
const MEMBER_COOKIE = "stella_slack_member";

const ID_PATTERN = /^[a-z2-7]{26}$/u;

const d1 = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("The DB binding is missing.");
  return env.DB;
};

const bucket = previewBucket;

const readVar = (env: Cloudflare.Env, name: string): string => {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" ? value.trim() : "";
};

const newId = (): string => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  let id = "";
  for (const byte of bytes) id += alphabet[byte & 31];
  return id;
};

export type PreviewSettings = { access: SlackPreviewAccess; ttlDays: number };

const isAccess = (value: unknown): value is SlackPreviewAccess => value === "public" || value === "members";

export const isPreviewTtl = (value: unknown): value is number =>
  (SLACK_PREVIEW_TTL_DAYS_CHOICES as readonly number[]).includes(value as number);

export const loadPreviewSettings = async (
  env: Cloudflare.Env,
  teamId: string,
  repo?: string | null,
): Promise<PreviewSettings> => {
  const [row, repoRow] = await Promise.all([
    d1(env)
      .prepare("SELECT access, ttl_days FROM slack_preview_settings WHERE team_id = ?")
      .bind(teamId)
      .first<{ access: string; ttl_days: number }>(),
    repo
      ? d1(env)
          .prepare("SELECT preview_access, preview_ttl_days FROM slack_repos WHERE team_id = ? AND full_name = ? COLLATE NOCASE")
          .bind(teamId, repo)
          .first<{ preview_access: string | null; preview_ttl_days: number | null }>()
      : Promise.resolve(null),
  ]);
  const workspace: PreviewSettings = {
    access: isAccess(row?.access) ? row.access : SLACK_PREVIEW_ACCESS_DEFAULT,
    ttlDays: row && row.ttl_days > 0 ? row.ttl_days : SLACK_PREVIEW_TTL_DAYS_DEFAULT,
  };
  return {
    access: isAccess(repoRow?.preview_access) ? repoRow.preview_access : workspace.access,
    ttlDays: repoRow?.preview_ttl_days && repoRow.preview_ttl_days > 0 ? repoRow.preview_ttl_days : workspace.ttlDays,
  };
};

export const savePreviewSettings = async (
  env: Cloudflare.Env,
  teamId: string,
  patch: Partial<PreviewSettings>,
): Promise<void> => {
  const current = await loadPreviewSettings(env, teamId);
  await d1(env)
    .prepare(
      `INSERT INTO slack_preview_settings (team_id, access, ttl_days, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (team_id) DO UPDATE SET access = excluded.access, ttl_days = excluded.ttl_days,
         updated_at = excluded.updated_at`,
    )
    .bind(teamId, patch.access ?? current.access, patch.ttlDays ?? current.ttlDays, Date.now())
    .run();
};

const usage = async (env: Cloudflare.Env, teamId: string): Promise<{ bytes: number; live: number }> => {
  const workspace = await loadPreviewSettings(env, teamId);
  const row = await d1(env)
    .prepare(
      `SELECT COALESCE(SUM(p.bytes), 0) AS bytes, COUNT(*) AS live FROM slack_previews p
       LEFT JOIN slack_repos r ON r.team_id = p.team_id AND r.full_name = p.repo COLLATE NOCASE
       WHERE p.team_id = ? AND p.deleted_at IS NULL AND p.created_at + COALESCE(r.preview_ttl_days, ?) * ? > ?`,
    )
    .bind(teamId, workspace.ttlDays, DAY_MS, Date.now())
    .first<{ bytes: number; live: number }>();
  return { bytes: row?.bytes ?? 0, live: row?.live ?? 0 };
};

const quotaFor = async (env: Cloudflare.Env, ownerId: string | null): Promise<number> => {
  if (!ownerId) return 0;
  const access = await ownerGateStub(env.OWNER_GATES, ownerId).billingAccess();
  return quotaBytes(access.audience as ManagedModelAudience);
};

export const describePreviews = async (
  env: Cloudflare.Env,
  teamId: string,
  ownerId: string | null,
  repo?: string,
): Promise<SlackWorkspacePreviews> => {
  const settings = await loadPreviewSettings(env, teamId, repo);
  const [used, quotaBytes] = await Promise.all([
    usage(env, teamId),
    quotaFor(env, ownerId).catch(() => 0),
  ]);
  return {
    access: settings.access,
    ttlDays: settings.ttlDays,
    usedBytes: used.bytes,
    quotaBytes,
    live: used.live,
    maxPreviewBytes: MAX_PREVIEW_BYTES,
  };
};

const sitesHost = (env: Cloudflare.Env): { before: string; after: string } | null => {
  const pattern = readVar(env, "SITES_HOST").trim().toLowerCase().replace(/^https?:\/\//u, "").replace(/\/.*$/u, "");
  const parts = pattern.split("*");
  if (parts.length !== 2 || !parts[1]?.includes(".")) return null;
  return { before: parts[0] ?? "", after: parts[1] ?? "" };
};

const sharedOrigin = (env: Cloudflare.Env): string => readVar(env, "SITES_SHARED_ORIGIN").replace(/\/+$/u, "");

const previewOrigin = (env: Cloudflare.Env, id: string): string | null => {
  const host = sitesHost(env);
  if (host) return `https://${host.before}${id}${host.after}`;
  return sharedOrigin(env) || null;
};

const previewLink = (env: Cloudflare.Env, id: string): string | null => {
  const host = sitesHost(env);
  if (host) return `https://${host.before}${id}${host.after}/`;
  const origin = sharedOrigin(env);
  return origin ? `${origin}/${id}/` : null;
};

const authOrigin = (env: Cloudflare.Env, request?: Request): string =>
  slackPublicOrigin(env, request) || readVar(env, "CLOUD_BUILDER_PUBLIC_URL").replace(/\/+$/u, "");

const safePath = (value: string | null): string =>
  value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\") && value.length < 2_000
    ? value
    : "/";

const escapeHtml = (value: string): string =>
  value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

const page = (status: number, title: string, body: string, extra?: HeadersInit): Response =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f7f6f3;color:#1f1f1d}main{max-width:440px;padding:32px 24px;text-align:center}h1{font-size:22px;font-weight:600;margin:0 0 8px}p{margin:0 0 12px;color:#6b6a66}.button{display:inline-block;margin-top:12px;padding:10px 18px;border:0;border-radius:999px;background:#1f1f1d;color:#f7f6f3;text-decoration:none;font:inherit;font-weight:500;cursor:pointer}form{margin-top:32px;padding-top:24px;border-top:1px solid #dddbd5}input{width:100%;box-sizing:border-box;padding:10px 14px;border-radius:12px;border:1px solid #c9c7c1;background:#fff;color:inherit;font:inherit}@media (prefers-color-scheme:dark){body{background:#161615;color:#ecebe8}p{color:#a3a29e}.button{background:#ecebe8;color:#161615}form{border-color:#33332f}input{background:#20201e;border-color:#45443f}}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        ...extra,
      },
    },
  );

const missing = (): Response =>
  page(404, "This preview isn't here", "<p>The link is wrong, or the preview expired. Ask Stella in Slack for a fresh one.</p>");

const cookieValues = (request: Request, name: string): string[] => {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index !== -1 && part.slice(0, index).trim() === name) values.push(part.slice(index + 1).trim());
  }
  return values;
};

const hostCookie = (name: string, value: string, ttlMs: number): string =>
  `${name}=${value}; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}; HttpOnly; Secure; SameSite=Lax`;

type PublishClaims = { team: string; conv: string };

const HELPER_DIR = "/opt/stella-preview";
const PUBLISH_HELPER = "/usr/local/bin/stella-publish";
const SHOT_HELPER = "/usr/local/bin/stella-shot";
const TOOL_UID = 42424;

const shellQuote = (value: string): string => `'${value.replace(/'/gu, `'\\''`)}'`;

const writeFile = (path: string, content: string, mode: string, owner: string): string =>
  `printf '%s' ${shellQuote(btoa(content))} | base64 -d > ${shellQuote(path)} && chown ${owner} ${shellQuote(path)} && chmod ${mode} ${shellQuote(path)}`;

const conversationBinding = async (
  env: Cloudflare.Env,
  conversationId: string,
): Promise<{ team_id: string; owner_id: string } | null> =>
  await d1(env)
    .prepare("SELECT team_id, owner_id FROM slack_threads WHERE conversation_id = ? LIMIT 1")
    .bind(conversationId)
    .first<{ team_id: string; owner_id: string }>();

const payingOwner = async (env: Cloudflare.Env, claims: PublishClaims): Promise<string | null> => {
  const [install, bound] = await Promise.all([loadInstallation(env, claims.team), conversationBinding(env, claims.conv)]);
  if (!install?.ownerId || bound?.team_id !== claims.team || bound.owner_id !== install.ownerId) return null;
  return install.ownerId;
};

const NOT_CONNECTED = "This workspace isn't connected to the Stella account this conversation runs on anymore.";

export const prepareSlackPreviews = async (
  env: Partial<Cloudflare.Env>,
  session: Pick<ExecutionSession, "exec">,
  conversationId: string,
  origin: string,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<void> => {
  if (!isSlackConversationId(conversationId)) return;
  try {
    const teamId = (await conversationBinding(env as Cloudflare.Env, conversationId))?.team_id;
    if (!teamId) return;
    const capability = await signToken<PublishClaims>(
      env as Cloudflare.Env,
      PUBLISH,
      { team: teamId, conv: conversationId },
      PUBLISH_TTL_MS,
    );
    const command = [
      "set -e",
      `mkdir -p ${HELPER_DIR}`,
      `chown root:${TOOL_UID} ${HELPER_DIR}`,
      `chmod 0750 ${HELPER_DIR}`,
      writeFile(`${HELPER_DIR}/capability`, capability, "0640", `root:${TOOL_UID}`),
      writeFile(`${HELPER_DIR}/origin`, origin, "0644", "root:root"),
      writeFile(PUBLISH_HELPER, publishScript, "0755", "root:root"),
      writeFile(SHOT_HELPER, shotScript, "0755", "root:root"),
    ].join("\n");
    const result = await session.exec(command, {
      timeout: 30_000,
    } as Parameters<ExecutionSession["exec"]>[1]);
    log(result.success ? "slack_preview_helper_ready" : "slack_preview_helper_failed", {
      teamId,
      ...(result.success ? {} : { exitCode: result.exitCode }),
    });
  } catch (error) {
    log("slack_preview_helper_failed", { message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
  }
};

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  rss: "application/rss+xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  pdf: "application/pdf",
  wasm: "application/wasm",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  zip: "application/zip",
};

const contentTypeOf = (path: string): string => CONTENT_TYPES[extensionOf(path)] ?? "application/octet-stream";

class UploadError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

class ByteReader {
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private done = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(count: number): Promise<boolean> {
    while (this.buffered < count && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) this.done = true;
      else if (value?.byteLength) {
        this.chunks.push(value);
        this.buffered += value.byteLength;
      }
    }
    return this.buffered >= count;
  }

  async read(count: number): Promise<Uint8Array | null> {
    if (!(await this.fill(count))) return null;
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count) {
      const head = this.chunks[0]!;
      const take = Math.min(head.byteLength, count - offset);
      out.set(head.subarray(0, take), offset);
      offset += take;
      if (take === head.byteLength) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.buffered -= count;
    return out;
  }

  async skip(count: number): Promise<boolean> {
    let left = count;
    while (left > 0) {
      const step = Math.min(left, 1024 * 1024);
      if (!(await this.read(step))) return false;
      left -= step;
    }
    return true;
  }
}

const cString = (bytes: Uint8Array): string => {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
};

const octal = (bytes: Uint8Array): number => {
  if (bytes[0]! & 0x80) throw new UploadError("A file in the upload is too large.");
  const text = cString(bytes).trim();
  return text ? parseInt(text, 8) : 0;
};

const paxRecords = (bytes: Uint8Array): Record<string, string> => {
  const text = new TextDecoder().decode(bytes);
  const records: Record<string, string> = {};
  let index = 0;
  while (index < text.length) {
    const space = text.indexOf(" ", index);
    if (space === -1) break;
    const length = parseInt(text.slice(index, space), 10);
    if (!length) break;
    const record = text.slice(space + 1, index + length - 1);
    const equals = record.indexOf("=");
    if (equals !== -1) records[record.slice(0, equals)] = record.slice(equals + 1);
    index += length;
  }
  return records;
};

type TarEntry = { path: string; data: Uint8Array };

async function* tarFiles(stream: ReadableStream<Uint8Array>): AsyncGenerator<TarEntry> {
  const reader = new ByteReader(stream.getReader());
  let longName: string | null = null;
  let paxPath: string | null = null;
  let paxSize: number | null = null;
  for (;;) {
    const header = await reader.read(512);
    if (!header || header.every((byte) => byte === 0)) return;
    const type = String.fromCharCode(header[156]!);
    const size = paxSize ?? octal(header.subarray(124, 136));
    const padded = Math.ceil(size / 512) * 512;
    if (type === "L" || type === "x" || type === "g") {
      if (size > 64 * 1024) throw new UploadError("The upload isn't a valid archive.");
      const body = await reader.read(padded);
      if (!body) throw new UploadError("The upload ended early.");
      if (type === "L") longName = cString(body.subarray(0, size));
      else if (type === "x") {
        const records = paxRecords(body.subarray(0, size));
        paxPath = records.path ?? null;
        paxSize = records.size ? Number(records.size) : null;
      }
      continue;
    }
    const prefix = cString(header.subarray(345, 500));
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${cString(header.subarray(0, 100))}` : cString(header.subarray(0, 100)));
    longName = null;
    paxPath = null;
    paxSize = null;
    if (type !== "0" && type !== "\0" && type !== "7") {
      if (!(await reader.skip(padded))) throw new UploadError("The upload ended early.");
      continue;
    }
    const limit = name.replace(/^\.\//u, "") === WORKER_CODE ? MAX_CODE_BYTES : MAX_FILE_BYTES;
    if (size > limit) {
      throw new UploadError(`${name.replace(/^\.\//u, "")} is larger than ${limit / MB} MB.`, 413);
    }
    const body = await reader.read(padded);
    if (!body) throw new UploadError("The upload ended early.");
    yield { path: name, data: body.subarray(0, size) };
  }
}

const publishFailure = (error: unknown): Response => {
  if (error instanceof UploadError) return Response.json({ error: error.message }, { status: error.status });
  console.error(
    JSON.stringify({
      event: "slack_preview_upload_failed",
      message: error instanceof Error ? error.message.slice(0, 300) : String(error),
    }),
  );
  return Response.json({ error: "Stella couldn't store the preview. Try again." }, { status: 502 });
};

const deletePrefix = async (env: Cloudflare.Env, prefix: string): Promise<void> => {
  let cursor: string | undefined;
  do {
    const listed = await bucket(env).list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length) await bucket(env).delete(keys);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
};

const formatMb = (bytes: number): string => `${Math.round((bytes / MB) * 10) / 10} MB`;

type UploadClaims = { id: string; team: string; conv: string; bytes: number; files: number; parts: number; kind: PreviewKind };
type PreviewKind = "static" | "worker";

const UPLOAD: TokenKind = { prefix: "su1", domain: "stella.slack-preview-upload.v1" };
const UPLOAD_TTL_MS = 30 * 60_000;
const MAX_PARTS = 16;

const publish = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const header = request.headers.get("authorization") ?? "";
  const claims = header.startsWith("Bearer ")
    ? await verifyToken<PublishClaims>(env, PUBLISH, header.slice(7).trim())
    : null;
  if (!claims) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const ownerId = await payingOwner(env, claims);
  if (!ownerId) return Response.json({ error: NOT_CONNECTED }, { status: 403 });
  if (!sitesHost(env) && !sharedOrigin(env)) return Response.json({ error: "Previews aren't set up on this deployment." }, { status: 503 });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_UPLOAD_BYTES) {
    return Response.json({ error: `The upload is larger than ${formatMb(MAX_UPLOAD_BYTES)}.` }, { status: 413 });
  }
  if (!request.body) return Response.json({ error: "Send the site as a gzipped tar." }, { status: 400 });

  const url = new URL(request.url);
  const token = url.searchParams.get("upload");
  const upload = token ? await verifyToken<UploadClaims>(env, UPLOAD, token) : null;
  if (token && !upload) return Response.json({ error: "The upload expired. Run stella-publish again." }, { status: 400 });
  if (upload && (upload.team !== claims.team || upload.conv !== claims.conv)) {
    return Response.json({ error: "Unauthorized" }, { status: 403 });
  }
  if (upload && upload.parts >= MAX_PARTS) {
    return Response.json({ error: `A preview can be uploaded in at most ${MAX_PARTS} parts.` }, { status: 413 });
  }
  const final = url.searchParams.get("final") !== "0";
  const kind: PreviewKind = upload?.kind ?? (url.searchParams.get("kind") === "worker" ? "worker" : "static");
  if (kind === "worker" && !sitesHost(env)) {
    return Response.json(
      { error: "This Stella server shares one address for all its sites, so it can only preview static sites; live previews of Worker apps need SITES_HOST." },
      { status: 400 },
    );
  }
  const commit = (url.searchParams.get("commit") ?? "").slice(0, 40);
  const repo =
    (url.searchParams.get("repo") ?? "").slice(0, 200) ||
    ((await resolveConversationRepo(env, claims.conv).catch(() => null))?.repo?.fullName ?? "");
  const settings = await loadPreviewSettings(env, claims.team, repo || null);
  const [used, quota] = await Promise.all([usage(env, claims.team), quotaFor(env, ownerId)]);
  if (!upload && used.live >= MAX_LIVE_PREVIEWS) {
    return Response.json(
      { error: `This workspace has ${used.live} live previews, the most it can hold. Older ones free up as they expire.` },
      { status: 429 },
    );
  }
  const before = upload?.bytes ?? 0;
  const room = Math.min(MAX_PREVIEW_BYTES - before, quota - used.bytes);
  if (room <= 0) {
    return Response.json(
      {
        error:
          before > 0 && quota - used.bytes > 0
            ? `The site is larger than ${formatMb(MAX_PREVIEW_BYTES)}, the most one preview can be.`
            : `This workspace's previews use ${formatMb(used.bytes)} of its ${formatMb(quota)} on the owner's plan. Older previews free up space as they expire, or the owner can shorten how long they last on stella.sh/crew.`,
      },
      { status: 413 },
    );
  }

  const id = upload?.id ?? newId();
  const prefix = `${KEY_PREFIX}/${id}/`;
  const now = Date.now();
  if (!upload) {
    await d1(env)
      .prepare(
        `INSERT INTO slack_previews (id, team_id, conversation_id, created_at, bytes, files, spa, repo, commit_sha, kind, ready)
         VALUES (?, ?, ?, ?, 0, 0, 1, ?, ?, ?, 0)`,
      )
      .bind(id, claims.team, claims.conv, now, repo || null, commit || null, kind)
      .run();
  }
  const abandon = async () => {
    await deletePrefix(env, prefix).catch(() => {});
    await d1(env).prepare("UPDATE slack_previews SET deleted_at = ? WHERE id = ?").bind(Date.now(), id).run().catch(() => {});
  };
  const seen = new Set<string>();
  let bytes = 0;
  const pending = new Set<Promise<unknown>>();
  let pendingBytes = 0;
  let firstError: unknown = null;
  try {
    const stream =
      request.headers.get("content-type") === "application/x-tar"
        ? request.body
        : request.body.pipeThrough(new DecompressionStream("gzip"));
    for await (const entry of tarFiles(stream)) {
      const path = cleanPath(entry.path);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      bytes += entry.data.byteLength;
      if ((upload?.files ?? 0) + seen.size > MAX_FILES) throw new UploadError(`The site has more than ${MAX_FILES} files.`, 413);
      if (before + bytes > MAX_PREVIEW_BYTES) {
        throw new UploadError(`The site is larger than ${formatMb(MAX_PREVIEW_BYTES)}, the most one preview can be.`, 413);
      }
      if (bytes > room) {
        throw new UploadError(
          `The site doesn't fit: this workspace has ${formatMb(Math.max(0, quota - used.bytes))} left of ${formatMb(quota)} for previews.`,
          413,
        );
      }
      const size = entry.data.byteLength;
      const put = bucket(env)
        .put(`${prefix}${path}`, entry.data, { httpMetadata: { contentType: contentTypeOf(path) } })
        .catch((error: unknown) => {
          firstError ??= error;
        })
        .finally(() => {
          pending.delete(put);
          pendingBytes -= size;
        });
      pending.add(put);
      pendingBytes += size;
      while (pending.size >= 8 || pendingBytes > 24 * MB) await Promise.race(pending);
      if (firstError) throw firstError;
    }
    await Promise.all(pending);
    if (firstError) throw firstError;
  } catch (error) {
    await Promise.allSettled(pending);
    await abandon();
    return publishFailure(error instanceof TypeError && /gzip|decompress|header/iu.test(error.message)
      ? new UploadError("The upload isn't a gzipped tar.")
      : error);
  }

  const totalBytes = before + bytes;
  const totalFiles = (upload?.files ?? 0) + seen.size;
  if (!final) {
    await d1(env).prepare("UPDATE slack_previews SET bytes = ?, files = ? WHERE id = ?").bind(totalBytes, totalFiles, id).run();
    const next = await signToken<UploadClaims>(
      env,
      UPLOAD,
      { id, team: claims.team, conv: claims.conv, bytes: totalBytes, files: totalFiles, parts: (upload?.parts ?? 0) + 1, kind },
      UPLOAD_TTL_MS,
    );
    return Response.json({ id, upload: next, bytes: totalBytes, files: totalFiles }, { headers: { "cache-control": "no-store" } });
  }

  let spa = 1;
  if (kind === "worker") {
    const [manifestObject, code] = await Promise.all([
      bucket(env).get(`${prefix}${WORKER_MANIFEST}`),
      bucket(env).head(`${prefix}${WORKER_CODE}`),
    ]);
    const manifest = manifestObject ? parseWorkerManifest(await manifestObject.json().catch(() => null)) : "The upload has no stella-worker.json.";
    if (typeof manifest === "string" || !code) {
      await abandon();
      return Response.json({ error: typeof manifest === "string" ? manifest : "The upload has no server code." }, { status: 400 });
    }
    spa = manifest.assets.notFoundHandling === "single-page-application" ? 1 : 0;
  } else {
    const [index, notFound] = await Promise.all([bucket(env).head(`${prefix}index.html`), bucket(env).head(`${prefix}404.html`)]);
    if (!index) {
      await abandon();
      return Response.json({ error: "The site has no index.html at its top level." }, { status: 400 });
    }
    spa = notFound ? 0 : 1;
  }
  await d1(env)
    .prepare("UPDATE slack_previews SET bytes = ?, files = ?, spa = ?, commit_sha = COALESCE(?, commit_sha), ready = 1 WHERE id = ?")
    .bind(totalBytes, totalFiles, spa, commit || null, id)
    .run();
  console.log(
    JSON.stringify({ event: "slack_preview_published", teamId: claims.team, id, kind, bytes: totalBytes, files: totalFiles, access: settings.access }),
  );
  return Response.json(
    {
      id,
      kind,
      url: previewLink(env, id),
      access: settings.access,
      expiresAt: now + settings.ttlDays * DAY_MS,
      bytes: totalBytes,
      files: totalFiles,
    },
    { headers: { "cache-control": "no-store" } },
  );
};

const CAPTURE_PATH = `${SLACK_PREVIEWS_PATH}/capture`;
const DEFAULT_VIEWS = [
  { name: "desktop", width: 1440, height: 900, scale: 1, mobile: false },
  { name: "phone", width: 390, height: 844, scale: 3, mobile: true },
];

const capture = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const header = request.headers.get("authorization") ?? "";
  const claims = header.startsWith("Bearer ")
    ? await verifyToken<PublishClaims>(env, PUBLISH, header.slice(7).trim())
    : null;
  if (!claims) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!env.BROWSER_GATEWAY) return Response.json({ error: "Screenshots aren't available on this deployment." }, { status: 503 });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const raw = typeof body?.url === "string" ? body.url : "";
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return Response.json({ error: "Pass the page's full https URL." }, { status: 400 });
  }
  if (target.protocol !== "https:") return Response.json({ error: "Only https pages can be captured." }, { status: 400 });
  const id = previewIdFor(new Request(target), env);
  const preview = id ? await loadPreview(env, id) : null;
  let navigate = target.toString();
  if (preview) {
    if (preview.team_id !== claims.team) return Response.json({ error: "That preview belongs to another workspace." }, { status: 403 });
    const settings = await loadPreviewSettings(env, preview.team_id, preview.repo);
    if (settings.access !== "public") {
      const origin = previewOrigin(env, preview.id);
      const grant = await signToken<GrantClaims>(
        env,
        GRANT,
        { p: preview.id, t: preview.team_id, r: safePath(`${target.pathname}${target.search}`) },
        5 * 60_000,
      );
      navigate = `${origin}/__stella/auth?g=${encodeURIComponent(grant)}`;
    }
  } else if (!(await conversationAllowsHost(env, claims.conv, target.hostname.toLowerCase()).catch(() => false))) {
    return Response.json(
      {
        error: `${target.hostname} isn't a Stella preview of this workspace, and this environment's network access doesn't include it. Capture the preview link stella-publish printed.`,
      },
      { status: 403 },
    );
  }
  const views = Array.isArray(body?.views) && body.views.length ? body.views : DEFAULT_VIEWS;
  const fullPage = body?.fullPage === true;
  const recording = body?.recording && typeof body.recording === "object" ? body.recording : null;
  const ownerId = await payingOwner(env, claims);
  if (!ownerId) return Response.json({ error: NOT_CONNECTED }, { status: 403 });
  const gateway = env.BROWSER_GATEWAY;
  let upstream: Response;
  try {
    const metered = await meteredCapture(env, ownerId, "browser-site-capture", () =>
      gateway.fetch("https://browser-gateway/internal/sites/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: navigate,
          views: (views as Array<Record<string, unknown>>).map((view) => ({ ...view, fullPage: view.fullPage ?? fullPage })),
          ...(typeof body?.waitFor === "string" ? { waitFor: body.waitFor } : {}),
          ...(recording ? { recording } : {}),
        }),
        signal: AbortSignal.timeout(170_000),
      }),
    );
    if (!metered.ok) return Response.json({ error: metered.message }, { status: 402 });
    upstream = metered.response;
  } catch {
    return Response.json({ error: "The cloud browser didn't answer. Try again." }, { status: 503 });
  }
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    console.warn(JSON.stringify({ event: "slack_preview_capture_failed", status: upstream.status, body: text.slice(0, 300) }));
    return Response.json({ error: "The cloud browser couldn't capture that page. Try again." }, { status: 502 });
  }
  console.log(JSON.stringify({ event: "slack_preview_captured", teamId: claims.team, preview: preview?.id ?? null, recording: Boolean(recording) }));
  return new Response(upstream.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
};

type PreviewRow = {
  id: string;
  team_id: string;
  created_at: number;
  spa: number;
  repo: string | null;
  deleted_at: number | null;
  kind: string;
  ready: number;
};

const loadPreview = async (env: Cloudflare.Env, id: string): Promise<PreviewRow | null> => {
  if (!ID_PATTERN.test(id)) return null;
  const row = await d1(env)
    .prepare("SELECT id, team_id, created_at, spa, repo, deleted_at, kind, ready FROM slack_previews WHERE id = ?")
    .bind(id)
    .first<PreviewRow>();
  return row && !row.deleted_at && row.ready ? row : null;
};

type SigninState = { p: string; r: string; n: string };
type GrantClaims = { p: string; t: string; r: string };
type ViewClaims = { t: string };
type MemberClaims = { t: string; u: string };
type DmLinkClaims = { p: string; r: string; t: string; u: string };

const memberCookie = async (env: Cloudflare.Env, team: string, user: string): Promise<string> =>
  `${MEMBER_COOKIE}=${await signToken<MemberClaims>(env, MEMBER, { t: team, u: user }, MEMBER_TTL_MS)}; Path=${SLACK_PREVIEWS_PATH}/; Max-Age=${Math.floor(MEMBER_TTL_MS / 1000)}; HttpOnly; Secure; SameSite=Lax`;

const grantRedirect = async (env: Cloudflare.Env, preview: PreviewRow, path: string, extra?: HeadersInit) => {
  const origin = previewOrigin(env, preview.id);
  if (!origin) return missing();
  const grant = await signToken<GrantClaims>(env, GRANT, { p: preview.id, t: preview.team_id, r: path }, 2 * 60_000);
  const headers = new Headers(extra);
  headers.set("location", `${origin}/__stella/auth?g=${encodeURIComponent(grant)}`);
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  return new Response(null, { status: 302, headers });
};

const signin = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const url = new URL(request.url);
  const preview = await loadPreview(env, url.searchParams.get("p") ?? "");
  if (!preview) return missing();
  const path = safePath(url.searchParams.get("r"));
  for (const value of cookieValues(request, MEMBER_COOKIE)) {
    const member = await verifyToken<MemberClaims>(env, MEMBER, value);
    if (member?.t === preview.team_id) return await grantRedirect(env, preview, path);
  }
  const install = await loadInstallation(env, preview.team_id);
  if (!install) return missing();
  const clientId = slackSecret(env, "SLACK_CLIENT_ID");
  if (url.searchParams.get("via") !== "slack" || !clientId) {
    const viaSlack = new URL(request.url);
    viaSlack.searchParams.set("via", "slack");
    const team = escapeHtml(install.teamName);
    return page(
      200,
      `Sign in to ${install.teamName}`,
      `<p>This preview is for members of the ${team} Slack workspace.</p>${
        clientId ? `<a class="button" href="${escapeHtml(viaSlack.toString())}">Sign in with Slack</a>` : ""
      }<form method="post" action="${SIGNIN_DM_PATH}"><p>Or get a sign-in link from Stella in a Slack DM:</p><input type="hidden" name="p" value="${preview.id}"><input type="hidden" name="r" value="${escapeHtml(path)}"><input name="email" type="email" required placeholder="Your email in ${team}" autocomplete="email"><button class="button" type="submit">Send me a link</button></form>`,
      { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" },
    );
  }
  const nonce = newId();
  const state = await signToken<SigninState>(env, SIGNIN_STATE, { p: preview.id, r: path, n: nonce }, 10 * 60_000);
  const authorize = new URL("https://slack.com/openid/connect/authorize");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", "openid profile");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("nonce", nonce);
  authorize.searchParams.set("team", preview.team_id);
  authorize.searchParams.set("redirect_uri", `${authOrigin(env, request)}${OIDC_CALLBACK_PATH}`);
  return new Response(null, { status: 302, headers: { location: authorize.toString(), "cache-control": "no-store" } });
};

const jwtPayload = (token: string): Record<string, unknown> | null => {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const padded = part.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
};

const signinCallback = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const url = new URL(request.url);
  const state = await verifyToken<SigninState>(env, SIGNIN_STATE, url.searchParams.get("state") ?? "");
  if (!state) return page(400, "That sign-in link expired", "<p>Open the preview link again to sign in.</p>");
  const preview = await loadPreview(env, state.p);
  if (!preview) return missing();
  const code = url.searchParams.get("code");
  if (!code) return page(403, "Sign-in canceled", "<p>Open the preview link again to sign in with Slack.</p>");
  const clientId = slackSecret(env, "SLACK_CLIENT_ID");
  const clientSecret = slackSecret(env, "SLACK_CLIENT_SECRET");
  if (!clientId || !clientSecret) return page(503, "Sign-in isn't available", "<p>Slack sign-in isn't set up here.</p>");
  const exchanged = await fetch("https://slack.com/api/openid.connect.token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: `${authOrigin(env, request)}${OIDC_CALLBACK_PATH}`,
    }),
  })
    .then(async (response) => (await response.json()) as { ok?: boolean; id_token?: string; error?: string })
    .catch(() => ({ ok: false, error: "network" }) as { ok?: boolean; id_token?: string; error?: string });
  const claims = exchanged.ok && exchanged.id_token ? jwtPayload(exchanged.id_token) : null;
  const team = claims?.["https://slack.com/team_id"];
  const user = claims?.["https://slack.com/user_id"];
  if (!claims || claims.nonce !== state.n || typeof team !== "string" || typeof user !== "string") {
    console.error(JSON.stringify({ event: "slack_preview_signin_failed", error: exchanged.error ?? "claims" }));
    return page(502, "Slack didn't confirm the sign-in", "<p>Open the preview link again to retry.</p>");
  }
  if (team !== preview.team_id) {
    return page(
      403,
      "This preview is for another workspace",
      "<p>You signed in to a different Slack workspace. Only members of the workspace the preview was made in can open it.</p>",
    );
  }
  return await grantRedirect(env, preview, state.r, { "set-cookie": await memberCookie(env, team, user) });
};

const appMessagesLink = (install: { appId: string; teamId: string }): string => {
  const link = new URL("https://slack.com/app_redirect");
  link.searchParams.set("app", install.appId);
  link.searchParams.set("team", install.teamId);
  return link.toString();
};

type LookedUpUser = {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  enterprise_user?: { enterprise_id?: string; teams?: string[] };
};

/** The bot token can also find Slack Connect guests and, on Enterprise Grid, people in the org's other workspaces. */
const memberOfTeam = (user: LookedUpUser, teamId: string, enterpriseId: string | null): boolean =>
  user.team_id === teamId ||
  Boolean(
    enterpriseId &&
      user.enterprise_user?.enterprise_id === enterpriseId &&
      user.enterprise_user.teams?.includes(teamId),
  );

const sendDmLink = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const form = await request.formData().catch(() => null);
  const preview = await loadPreview(env, String(form?.get("p") ?? ""));
  if (!preview) return missing();
  const install = await loadInstallation(env, preview.team_id);
  if (!install) return missing();
  const email = String(form?.get("email") ?? "").trim().slice(0, 254);
  const path = safePath(String(form?.get("r") ?? "/"));
  const sent = page(
    200,
    "Check Slack",
    `<p>If ${escapeHtml(email || "that email")} belongs to a member of ${escapeHtml(install.teamName)}, Stella just sent them a sign-in link in a direct message. It works for 15 minutes.</p><p>Find it in Slack under Apps, in Stella's Messages tab.</p><a class="button" href="${escapeHtml(appMessagesLink(install))}">Open Stella in Slack</a>`,
  );
  if (!/^[^@\s]+@[^@\s]+$/u.test(email)) return sent;
  const found = await slackTry<{ ok: boolean; user?: LookedUpUser }>(install.botToken, "users.lookupByEmail", { email });
  const user = found?.user;
  if (!user || user.deleted || user.is_bot || !memberOfTeam(user, preview.team_id, install.enterpriseId)) return sent;
  const token = await signToken<DmLinkClaims>(env, DM_LINK, { p: preview.id, r: path, t: preview.team_id, u: user.id }, DM_LINK_TTL_MS);
  const link = `${authOrigin(env, request)}${SIGNIN_DM_PATH}?t=${encodeURIComponent(token)}`;
  await slackTry(install.botToken, "chat.postMessage", {
    channel: user.id,
    text: `Here's your link to open the Stella preview you asked for: <${link}|Open the preview>. It works for 15 minutes. If you didn't ask for it, ignore this message.`,
    unfurl_links: false,
  });
  return sent;
};

const openDmLink = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const claims = await verifyToken<DmLinkClaims>(env, DM_LINK, new URL(request.url).searchParams.get("t") ?? "");
  if (!claims) return page(400, "That link expired", "<p>Open the preview again to get a new one.</p>");
  const preview = await loadPreview(env, claims.p);
  if (!preview || preview.team_id !== claims.t) return missing();
  return await grantRedirect(env, preview, claims.r, { "set-cookie": await memberCookie(env, claims.t, claims.u) });
};

export const handleSlackPreviewRoute = async (request: Request, env: Cloudflare.Env): Promise<Response | null> => {
  const { pathname } = new URL(request.url);
  if (pathname === SLACK_PREVIEWS_PATH && request.method === "POST") {
    try {
      return await publish(request, env);
    } catch (error) {
      return publishFailure(error);
    }
  }
  if (pathname === CAPTURE_PATH && request.method === "POST") {
    try {
      return await capture(request, env);
    } catch (error) {
      console.error(JSON.stringify({ event: "slack_preview_capture_error", message: String(error).slice(0, 300) }));
      return Response.json({ error: "Stella couldn't capture that page. Try again." }, { status: 502 });
    }
  }
  if (pathname === SIGNIN_PATH && request.method === "GET") return await signin(request, env);
  if (pathname === SIGNIN_DM_PATH && request.method === "POST") return await sendDmLink(request, env);
  if (pathname === SIGNIN_DM_PATH && request.method === "GET") return await openDmLink(request, env);
  if (pathname === OIDC_CALLBACK_PATH && request.method === "GET") return await signinCallback(request, env);
  return null;
};

const serveFile = async (
  request: Request,
  env: Cloudflare.Env,
  preview: PreviewRow,
  pathname: string,
  isPublic: boolean,
): Promise<Response> => {
  const decoded = decodePath(pathname);
  if (decoded === null) return missing();
  const relative = decoded.endsWith("/") ? `${decoded}index.html` : decoded;
  const path = cleanPath(relative);
  if (!path) return missing();
  const prefix = `${KEY_PREFIX}/${preview.id}/`;
  const options: R2GetOptions = { onlyIf: request.headers, range: request.headers };
  const respond = (object: R2Object | R2ObjectBody, status = 200): Response => {
    const html = (object.httpMetadata?.contentType ?? "").startsWith("text/html");
    const headers = servingHeaders(object, isPublic, html);
    if (!("body" in object)) return new Response(null, { status: 304, headers });
    if (object.range && "offset" in object.range && request.headers.has("range")) {
      const offset = object.range.offset ?? 0;
      const length = object.range.length ?? object.size - offset;
      headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
      status = 206;
    }
    return new Response(request.method === "HEAD" ? null : object.body, { status, headers });
  };

  const direct = await bucket(env).get(`${prefix}${path}`, options);
  if (direct) return respond(direct);
  if (!extensionOf(path)) {
    const directory = await bucket(env).head(`${prefix}${path}/index.html`);
    if (directory) {
      const url = new URL(request.url);
      return new Response(null, {
        status: 301,
        headers: { location: `${url.pathname}/${url.search}`, "cache-control": "no-store" },
      });
    }
    const page = await bucket(env).get(`${prefix}${path}.html`, options);
    if (page) return respond(page);
  }
  const wantsHtml = !extensionOf(path) || extensionOf(path) === "html" || (request.headers.get("accept") ?? "").includes("text/html");
  if (preview.spa && wantsHtml) {
    const index = await bucket(env).get(`${prefix}index.html`);
    if (index) return respond(index);
  }
  if (!preview.spa) {
    const notFound = await bucket(env).get(`${prefix}404.html`);
    if (notFound) return respond(notFound, 404);
  }
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
};

const refererSite = (request: Request): string | null => {
  try {
    const referer = new URL(request.headers.get("referer") ?? "");
    if (referer.origin !== new URL(request.url).origin) return null;
    const first = referer.pathname.split("/")[1] ?? "";
    return ID_PATTERN.test(first) ? first : null;
  } catch {
    return null;
  }
};

const previewIdFor = (request: Request, env: Cloudflare.Env): string | null => {
  const host = new URL(request.url).hostname.toLowerCase();
  const pattern = sitesHost(env);
  if (pattern) {
    const { before, after } = pattern;
    if (host.length <= before.length + after.length || !host.startsWith(before) || !host.endsWith(after)) return null;
    const label = host.slice(before.length, host.length - after.length);
    return ID_PATTERN.test(label) ? label : null;
  }
  const first = new URL(request.url).pathname.split("/")[1] ?? "";
  return ID_PATTERN.test(first) ? first : null;
};

const hasView = async (request: Request, env: Cloudflare.Env, teamId: string): Promise<boolean> => {
  for (const value of cookieValues(request, VIEW_COOKIE)) {
    const claims = await verifyToken<ViewClaims>(env, VIEW, value);
    if (claims?.t === teamId) return true;
  }
  return false;
};

const DISCONNECTED_MESSAGE =
  "This preview is paused because this Slack workspace isn't connected to a Stella account. It comes back when the workspace connects one again.";

export const servePreview = async (
  request: Request,
  env: Cloudflare.Env,
  exports: unknown,
  waiter: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response> => {
  const url = new URL(request.url);
  const readOnly = request.method === "GET" || request.method === "HEAD";
  const shared = !sitesHost(env);

  if (shared && url.pathname.startsWith("/__stella/open/")) {
    const id = url.pathname.slice("/__stella/open/".length).replace(/\/+$/u, "");
    if (!ID_PATTERN.test(id)) return missing();
    return new Response(null, { status: 302, headers: { location: `/${id}/`, "cache-control": "no-store" } });
  }
  if (shared) {
    const [, first = "", ...rest] = url.pathname.split("/");
    if (ID_PATTERN.test(first) && rest.length === 0) {
      return new Response(null, { status: 301, headers: { location: `/${first}/${url.search}`, "cache-control": "no-store" } });
    }
    if (!ID_PATTERN.test(first) && !url.pathname.startsWith("/__stella/")) {
      const referrer = refererSite(request);
      if (referrer) {
        return new Response(null, {
          status: 302,
          headers: { location: `/${referrer}${url.pathname}${url.search}`, "cache-control": "no-store" },
        });
      }
    }
  }

  if (url.pathname === "/__stella/auth") {
    const grant = await verifyToken<GrantClaims>(env, GRANT, url.searchParams.get("g") ?? "");
    const hostId = shared ? null : previewIdFor(request, env);
    if (!grant || (hostId && hostId !== grant.p)) {
      return page(403, "That sign-in link expired", "<p>Open the preview link again.</p>");
    }
    const view = await signToken<ViewClaims>(env, VIEW, { t: grant.t }, VIEW_TTL_MS);
    const headers = new Headers({ location: safePath(grant.r), "cache-control": "no-store", "referrer-policy": "no-referrer" });
    headers.append("set-cookie", hostCookie(VIEW_COOKIE, view, VIEW_TTL_MS));
    return new Response(null, { status: 302, headers });
  }

  const id = previewIdFor(request, env);
  const preview = id ? await loadPreview(env, id) : null;
  if (!preview) return missing();
  const isWorker = preview.kind === "worker";
  if (!readOnly && !isWorker) {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const [settings, install] = await Promise.all([
    loadPreviewSettings(env, preview.team_id, preview.repo),
    loadInstallation(env, preview.team_id),
  ]);
  if (!install || preview.created_at + settings.ttlDays * DAY_MS <= Date.now()) return missing();
  const isPublic = settings.access === "public";
  if (!isPublic && !(await hasView(request, env, preview.team_id))) {
    const target = new URL(`${authOrigin(env)}${SIGNIN_PATH}`);
    target.searchParams.set("p", preview.id);
    target.searchParams.set("r", `${url.pathname}${url.search}`);
    if (request.headers.get("sec-fetch-mode") === "navigate") {
      return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
    }
    return page(
      401,
      `Sign in to ${install.teamName}`,
      `<p>This preview is for members of the ${escapeHtml(install.teamName)} Slack workspace.</p><a class="button" href="${escapeHtml(target.toString())}">Sign in</a>`,
    );
  }
  const ownerId = install.ownerId;
  if (!ownerId) return pausedHostingPage(DISCONNECTED_MESSAGE);
  const paused = await hostingPause(env, ownerId);
  if (paused) return pausedHostingPage(`This preview is paused. ${paused}`);
  const startedAt = Date.now();
  const meter = (sku: HostingSku) => {
    recordHosting(env, waiter, ownerId, sku, sku === "static-site" ? 0 : Date.now() - startedAt);
  };
  if (isWorker) {
    if (shared) return page(503, "This preview can't run here", "<p>Live previews of apps need their own sites domain on this Stella server.</p>");
    const response = await serveWorkerPreview(request, env, exports, preview.id, isPublic);
    meter("dynamic-worker");
    response.headers.delete("service-worker-allowed");
    return response;
  }
  const pathname = shared ? url.pathname.slice(preview.id.length + 1) || "/" : url.pathname;
  const response = await serveFile(request, env, preview, pathname, isPublic);
  meter("static-site");
  response.headers.delete("service-worker-allowed");
  return response;
};

export class SitesHost extends WorkerEntrypoint<Cloudflare.Env> {
  override async fetch(request: Request): Promise<Response> {
    try {
      return await servePreview(request, this.env, this.ctx.exports, this.ctx);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "slack_preview_serve_failed",
          message: error instanceof Error ? error.message.slice(0, 300) : String(error),
        }),
      );
      return new Response("Preview unavailable. Try again.", { status: 503, headers: { "cache-control": "no-store" } });
    }
  }
}

export const sweepSlackPreviews = async (env: Cloudflare.Env): Promise<number> => {
  const now = Date.now();
  const { results } = await d1(env)
    .prepare(
      `SELECT p.id FROM slack_previews p
       LEFT JOIN slack_preview_settings s ON s.team_id = p.team_id
       LEFT JOIN slack_repos r ON r.team_id = p.team_id AND r.full_name = p.repo COLLATE NOCASE
       LEFT JOIN slack_installations i ON i.team_id = p.team_id AND i.revoked_at IS NULL
       WHERE p.deleted_at IS NULL
         AND (i.team_id IS NULL OR p.created_at + COALESCE(r.preview_ttl_days, s.ttl_days, ?) * ? <= ?
           OR (p.ready = 0 AND p.created_at + ? <= ?))
       LIMIT 300`,
    )
    .bind(SLACK_PREVIEW_TTL_DAYS_DEFAULT, DAY_MS, now, DAY_MS, now)
    .all<{ id: string }>();
  for (const { id } of results) {
    await destroyPreviewData(env, id).catch((error: unknown) => {
      console.warn(JSON.stringify({ event: "slack_preview_data_sweep_failed", id, message: String(error).slice(0, 200) }));
    });
    await deletePrefix(env, `${KEY_PREFIX}/${id}/`);
    await d1(env).prepare("UPDATE slack_previews SET deleted_at = ? WHERE id = ?").bind(now, id).run();
  }
  return results.length;
};
