// The `view` tool's picture of a view in the cloud, where no window draws it: the shared-view page
// (the one a view's share link opens, from the share origin's static files) runs the view in the
// cloud browser at Stella's side-panel size (workers/browser-gateway src/view-capture.ts), and the
// picture comes back to the orchestrator's view tool (cloud-view-tool.ts) or, through the turn broker,
// to a cloud task's (build-session/agent-view.ts). The browser time is metered as any capture's.
import {
  sharedViewPayloadScript,
  VIEW_SHARE_PAGE_PATH,
  VIEW_SHARE_PAYLOAD_MARKER,
  VIEW_SHARE_TITLE_MARKER,
  type SharedViewPayload,
} from "@stella/contracts/view-share";
import type { CloudViewShotResponse } from "@stella/executor-cloud/cloud-view-protocol";
import { meteredCapture } from "./browser-billing.js";

type ShotEnv = Pick<Cloudflare.Env, "OWNER_GATES"> & Partial<Pick<Cloudflare.Env, "BROWSER_GATEWAY">> & { CANVAS_SHARE_BASE_URL?: string };

export type CloudViewShot = Extract<CloudViewShotResponse, { shot: unknown }>["shot"];
export type CloudViewShotOutcome = { shot: CloudViewShot } | { missing: string };

const CAPTURE_TIMEOUT_MS = 30_000;
const TEMPLATE_TTL_MS = 10 * 60_000;
/** What the browser gateway takes in one request. */
const MAX_PAGE_BYTES = 960 * 1024;
/** The cloud doesn't know the user's theme; Stella's own look is dark. */
const SHOT_DARK = true;

let template: { origin: string; html: string; at: number } | null = null;

const pageTemplate = async (origin: string): Promise<string | null> => {
  if (template && template.origin === origin && Date.now() - template.at < TEMPLATE_TTL_MS) return template.html;
  const response = await fetch(new URL(VIEW_SHARE_PAGE_PATH, origin), { signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!response?.ok) return null;
  const html = await response.text();
  if (!html.includes(VIEW_SHARE_PAYLOAD_MARKER)) return null;
  template = { origin, html, at: Date.now() };
  return html;
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/** The line an error on screen points at ("… at line 5, col 22."), for the tool to quote it. */
const problemOf = (message: string | null): CloudViewShot["problem"] => {
  if (!message) return null;
  const line = /\bline (\d+)/u.exec(message)?.[1];
  return { phase: "render", message, ...(line ? { line: Number(line) } : {}) };
};

export const renderCloudViewShot = async (
  env: ShotEnv,
  ownerId: string,
  view: { title: string; source: string; data?: unknown },
): Promise<CloudViewShotOutcome> => {
  const gateway = env.BROWSER_GATEWAY;
  const origin = env.CANVAS_SHARE_BASE_URL;
  if (!gateway || !origin) return { missing: "the cloud browser isn't set up here" };
  const page = await pageTemplate(origin);
  if (!page) return { missing: "the cloud couldn't load the page that draws views" };
  const payload: SharedViewPayload = { v: 1, title: view.title, source: view.source, createdAt: Date.now(), ...(view.data !== undefined ? { data: view.data } : {}) };
  const html = page
    .replaceAll(VIEW_SHARE_TITLE_MARKER, () => escapeHtml(view.title || "Stella View"))
    .replace(VIEW_SHARE_PAYLOAD_MARKER, () => sharedViewPayloadScript(JSON.stringify(payload)));
  if (html.length > MAX_PAGE_BYTES) return { missing: "the view and its data are too big to draw in the cloud" };
  let metered: Awaited<ReturnType<typeof meteredCapture>>;
  try {
    metered = await meteredCapture(env, ownerId, "browser-view-shot", () =>
      gateway.fetch("https://browser-gateway/internal/views/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ html, origin, dark: SHOT_DARK }),
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
      }),
    );
  } catch (error) {
    return { missing: `the cloud browser didn't answer (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!metered.ok) return { missing: metered.message };
  const body = (await metered.response.json().catch(() => null)) as
    | { ok: true; image: string; pixelWidth: number; pixelHeight: number; contentHeight: number | null; dark: boolean; problem: string | null; alt: string }
    | { ok?: false; error?: string | { code?: string; message?: string; detail?: string } }
    | null;
  if (!body) return { missing: `the cloud browser failed (${metered.response.status})` };
  if (!body.ok) {
    const error = body.error;
    const said = typeof error === "string" ? error : error ? [error.message, error.detail].filter(Boolean).join(": ") : "";
    return { missing: said || "the cloud browser couldn't draw it" };
  }
  return {
    shot: {
      image: body.image,
      mimeType: "image/jpeg",
      pixelWidth: body.pixelWidth,
      pixelHeight: body.pixelHeight,
      contentHeight: body.contentHeight,
      dark: body.dark,
      problem: problemOf(body.problem),
      alt: body.alt,
    },
  };
};
