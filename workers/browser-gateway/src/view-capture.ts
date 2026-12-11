// A picture of a Stella View for the `view` tool in the cloud, where no window draws it: the
// shared-view page (canvas-share's /_view/page.html, with the view written in by cloud-builder) runs
// it as a link visitor's browser does, at Stella's side-panel size, and this returns its first
// screen cut below the last thing drawn, any error it shows, and its text for models without sight.
import type { BrowserGatewayEnv } from "./profile-session-core.js";
import { GatewayError } from "./errors.js";
import { withTimedBrowser } from "./timed-browser.js";

const WIDTH = 480;
const HEIGHT = 800;
const SCALE = 1.25;
const PAD = 20;
const MIN_HEIGHT = 120;
const NAVIGATION_TIMEOUT_MS = 15_000;
const READY_TIMEOUT_MS = 8_000;
const SETTLE_MS = 700;
const MAX_HTML_BYTES = 960 * 1024;
const MAX_ALT_CHARS = 2_000;

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

type ViewCaptureRequest = { html: string; origin: string; dark: boolean };

const parse = (body: unknown): ViewCaptureRequest => {
  const value = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const { html, origin, dark } = value;
  if (typeof html !== "string" || !html || html.length > MAX_HTML_BYTES) throw new GatewayError("bad_request", 400);
  if (typeof origin !== "string") throw new GatewayError("bad_request", 400);
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new GatewayError("bad_request", 400);
  }
  if (url.protocol !== "https:") throw new GatewayError("bad_request", 400);
  return { html, origin: url.origin, dark: dark === true };
};

// In the page: what the view drew (the share page's footer and full-height frames left out), the
// error bar's message if it shows one, and the view's text top to bottom.
const MEASURE_SCRIPT = `() => {
  const win = document.querySelector("[data-window]") || document.body;
  // The share page's own footer ("Made with Stella"): its last row, marked contentinfo on newer pages.
  const last = win.firstElementChild && win.firstElementChild.firstElementChild && win.firstElementChild.firstElementChild.lastElementChild;
  const footer = win.querySelector('[role="contentinfo"]') || (last && last.getAttribute("role") !== "alert" && last.querySelector('[role="link"], a') ? last : null);
  if (footer) footer.style.visibility = "hidden";
  const alert = win.querySelector('[role="alert"]');
  const fullHeight = window.innerHeight - 1;
  let bottom = 0;
  for (const el of win.querySelectorAll("*")) {
    if (footer && (el === footer || footer.contains(el))) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.height >= fullHeight) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || Number(style.opacity) < 0.02) continue;
    const painted = el.childElementCount === 0 || /^(CANVAS|IMG|SVG|VIDEO|svg)$/.test(el.tagName)
      || !/rgba\\(0, 0, 0, 0\\)|transparent/.test(style.backgroundColor) || parseFloat(style.borderTopWidth) > 0 || parseFloat(style.borderBottomWidth) > 0;
    if (painted) bottom = Math.max(bottom, r.bottom + window.scrollY);
  }
  const text = (win.innerText || "").split("\\n").map((l) => l.trim()).filter(Boolean);
  const footerText = footer ? (footer.innerText || "").trim() : "";
  return {
    bottom,
    problem: alert ? (alert.innerText || "").trim() : null,
    text: text.filter((l) => l !== footerText).join("\\n"),
  };
}`;

export async function captureView(env: BrowserGatewayEnv, body: unknown): Promise<Response> {
  const request = parse(body);
  // A page of its own on the share origin, so the page's scripts, styles and fonts load from there.
  const pageUrl = `${request.origin}/_view/__shot`;
  return await withTimedBrowser(env, 10_000, (browser) =>
    draw(browser, request, pageUrl).catch((error: unknown) => {
      // The page's own failure (it never drew, a script broke) is the tool's to report, not a gateway fault.
      const detail = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
      console.error(JSON.stringify({ service: "browser-gateway", event: "view_capture_failed", detail }));
      throw new GatewayError("internal_error", 500, detail);
    }),
  );
}

type Browser = Parameters<Parameters<typeof withTimedBrowser>[2]>[0];

async function draw(browser: Browser, request: ViewCaptureRequest, pageUrl: string): Promise<Response> {
  {
    const context = await browser.newContext({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: SCALE,
      colorScheme: request.dark ? "dark" : "light",
    });
    const page = await context.newPage();
    await page.route(pageUrl, (route) =>
      route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: request.html }),
    );
    await page.goto(pageUrl, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
    const ready = await page
      .waitForFunction(`() => document.documentElement.dataset.viewReady === "true" || !!document.querySelector('[role="alert"]')`, undefined, {
        timeout: READY_TIMEOUT_MS,
      })
      .then(() => true)
      .catch(() => false);
    if (!ready) {
      return Response.json({ ok: false, error: `it drew nothing within ${READY_TIMEOUT_MS / 1000} s` }, { headers: { "cache-control": "no-store" } });
    }
    await page.waitForTimeout(SETTLE_MS);
    const measured = (await page.evaluate(`(${MEASURE_SCRIPT})()`)) as { bottom: number; problem: string | null; text: string };
    // A short view gives a short picture; one showing an error keeps the whole first screen, as the user sees it.
    const height = measured.problem ? HEIGHT : Math.min(HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(measured.bottom + PAD)));
    const image = await page.screenshot({ type: "jpeg", quality: 84, clip: { x: 0, y: 0, width: WIDTH, height } });
    return Response.json(
      {
        ok: true,
        image: base64(new Uint8Array(image)),
        mimeType: "image/jpeg",
        pixelWidth: Math.round(WIDTH * SCALE),
        pixelHeight: Math.round(height * SCALE),
        contentHeight: measured.bottom > 0 ? Math.max(0, Math.round(measured.bottom - PAD)) : null,
        dark: request.dark,
        problem: measured.problem,
        alt: measured.text.slice(0, MAX_ALT_CHARS),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
}
