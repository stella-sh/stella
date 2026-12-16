import { isRuneGameSource, isRuneViewSource } from "@stella/views/rune-source";
import { GAME_REVIEW } from "@stella/views/game-review";
import { VIEW_CARD_MAX_SOURCE_BYTES } from "@stella/contracts/view-card";
import {
  sharedViewPayloadScript,
  VIEW_SHARE_PAGE_PATH,
  VIEW_SHARE_PAYLOAD_MARKER,
  VIEW_SHARE_TITLE_MARKER,
  type SharedViewPayload,
} from "@stella/contracts/view-share";
import type { CloudViewShotResponse } from "@stella/executor-cloud/cloud-view-protocol";
import { meteredCapture } from "./browser-billing.js";
import { injectHtmlViewBridge, isHtmlViewSource } from "@stella/views/html-view";

type ShotEnv = Pick<Cloudflare.Env, "OWNER_GATES"> & Partial<Pick<Cloudflare.Env, "BROWSER_GATEWAY">> & { CANVAS_SHARE_BASE_URL?: string };

export type CloudViewShot = Extract<CloudViewShotResponse, { shot: unknown }>["shot"];
export type CloudViewShotOutcome = { shot: CloudViewShot } | { missing: string };

const CAPTURE_TIMEOUT_MS = 30_000;
const TEMPLATE_TTL_MS = 10 * 60_000;
const MAX_PAGE_BYTES = 960 * 1024;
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

// The gateway reads role=alert at capture. Keep diagnostics off the picture
// and out of the saved source. A game runs inside the usual opaque player.
const reviewScript = `<script>
(() => {
  function fault(message) {
    if (!document.body || document.querySelector('[role=alert]')) return;
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    alert.textContent = String(message).slice(0, 1024);
    document.body.appendChild(alert);
  }
  window.addEventListener('message', ({data}) => {
    if (data?.type === 'stella:game-review' || data?.type === 'stella:game-error') fault(data.message);
  });
  const ready = new MutationObserver(() => {
    if (document.documentElement.dataset.viewReady !== 'true') return;
    ready.disconnect();
    requestAnimationFrame(() => {
      for (const el of document.querySelectorAll('[data-window] *')) {
        if (el.childElementCount || !el.textContent?.trim() || el.closest('[role=contentinfo]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.bottom <= 0 || r.top >= innerHeight || (r.left >= -4 && r.right <= innerWidth + 4)) continue;
        let parent = el.parentElement;
        while (parent && !['auto','scroll'].includes(getComputedStyle(parent).overflowX)) parent = parent.parentElement;
        if (!parent) return fault('“' + el.textContent.slice(0,64) + '” at x=' + Math.round(r.left) + '–' + Math.round(r.right) + ' falls outside the ' + innerWidth + ' pt view. <box> lays out a row; use <col> to stack.');
      }
    });
  });
  ready.observe(document.documentElement, {attributes:true, attributeFilter:['data-view-ready']});
})();
</script>`;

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
  let html: string;
  if (isHtmlViewSource(view.source)) {
    // An HTML view is its own page: drawn as written, with a still bridge (no calls) and its data.
    html = injectHtmlViewBridge(view.source, {
      storage: {},
      data: view.data ?? null,
      theme: { dark: SHOT_DARK, accent: "#4878db", platform: "web" },
      title: view.title,
      live: false,
    });
  } else {
    const page = await pageTemplate(origin);
    if (!page) return { missing: "the cloud couldn't load the page that draws views" };
    let source = view.source;
    // Never break a packed or near-limit bundle to instrument it.
    if (isRuneGameSource(source) && !source.startsWith("// @rune/game gzip", source.indexOf("\n") + 1) &&
        new TextEncoder().encode(source + GAME_REVIEW).length <= VIEW_CARD_MAX_SOURCE_BYTES) {
      source += GAME_REVIEW;
    }
    const payload: SharedViewPayload = { v: 1, title: view.title, source, createdAt: Date.now(), ...(view.data !== undefined ? { data: view.data } : {}) };
    html = page
      .replaceAll(VIEW_SHARE_TITLE_MARKER, () => escapeHtml(view.title || "Stella View"))
      .replace(VIEW_SHARE_PAYLOAD_MARKER, () => (isRuneViewSource(source) ? reviewScript : "") + sharedViewPayloadScript(JSON.stringify(payload)));
  }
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
