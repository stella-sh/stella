import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Shadow, Tokens } from "../../theme/tokens";

export const PDF_SCHEME = "stella-pdf";
export const PDF_RAIL_MAX_PAGES = 80;
export const PDF_MAX_RANGE_CHUNK = 2 * 1024 * 1024;
const PAGE_RAIL_THUMB_WIDTH = 76;

/** The page's URL on every platform; on Windows the engine loads it as WebView2's `https://<scheme>.localhost` form (engine webview.rs scheme_url). */
export const pdfViewerUrl = (path: string) => `${PDF_SCHEME}://localhost/${path}`;

/**
 * The system WebViews (WebKit, WebView2) lag Chromium's newest built-ins, which pdf.js's modern build expects.
 * desktop-rune declares the pdfjs-dist react-pdf pins, so Electron's react-pdf and this page show PDFs the same way.
 */
const PDFJS = dirname(Bun.resolveSync("pdfjs-dist/package.json", import.meta.dir));
const PDFJS_ASSETS: Record<string, { path: string; contentType: string }> = {
  "pdf.min.mjs": { path: join(PDFJS, "legacy/build/pdf.min.mjs"), contentType: "text/javascript; charset=utf-8" },
  "pdf.worker.min.mjs": { path: join(PDFJS, "legacy/build/pdf.worker.min.mjs"), contentType: "text/javascript; charset=utf-8" },
  "wasm/jbig2.wasm": { path: join(PDFJS, "wasm/jbig2.wasm"), contentType: "application/wasm" },
  "wasm/openjpeg.wasm": { path: join(PDFJS, "wasm/openjpeg.wasm"), contentType: "application/wasm" },
};

const cssShadow = (shadows: Shadow[]) => shadows.map((s) => `${s.inset ? "inset " : ""}${s.x}px ${s.y}px ${s.blur}px ${s.spread ?? 0}px ${s.color}`).join(", ");

export function pdfPageTheme(tokens: Tokens): string {
  const vars: Record<string, string> = {
    ...tokens.vars,
    "--focus-ring": cssShadow(tokens.shadow.focusRing),
    "--radius-sm": "6px",
    "--font-size-xs": "11px",
  };
  return `:root{color-scheme:${tokens.dark ? "dark" : "light"};${Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";")}}`;
}

const PAGE_CSS = `
html,body{margin:0;height:100%;overflow:hidden;background:var(--background);-webkit-user-select:none;user-select:none;cursor:default}
.layout{display:flex;height:100%;min-height:0}
.rail{display:flex;flex:0 0 auto;flex-direction:column;align-items:center;gap:12px;width:112px;padding:14px 0;overflow-y:auto;border-right:1px solid var(--border-weak, var(--border));box-sizing:border-box;scrollbar-width:thin}
.rail[hidden]{display:none}
.rail-page{display:flex;flex-direction:column;align-items:center;gap:5px;padding:0;border:0;background:transparent;color:var(--text-weak);font-size:var(--font-size-xs);font-variant-numeric:tabular-nums;cursor:default}
.rail-thumb{overflow:hidden;border-radius:3px;background:white;box-shadow:0 0 0 1px var(--border);transition:box-shadow .12s ease;width:${PAGE_RAIL_THUMB_WIDTH}px}
.rail-page:hover .rail-thumb{box-shadow:0 0 0 1px var(--text-weak)}
.rail-page[data-current="true"]{color:var(--text-strong)}
.rail-page[data-current="true"] .rail-thumb{box-shadow:0 0 0 2px var(--primary, #3b82f6)}
.rail-page:focus-visible{outline:none}
.rail-page:focus-visible .rail-thumb{box-shadow:var(--focus-ring)}
.scroll{flex:1 1 auto;min-width:0;min-height:0;overflow-y:auto;overflow-x:hidden;padding:16px;background:var(--background)}
.document{display:flex;flex-direction:column;align-items:center;gap:16px}
.page-wrap{width:100%;display:flex;justify-content:center}
.page{background:white;box-shadow:0 0 0 1px var(--border);border-radius:var(--radius-sm);overflow:hidden;flex:none}
canvas{display:block;width:100%;height:100%}
@media (max-width:594px){.rail{display:none}}
`;

const PAGE_SCRIPT = `
import * as pdfjs from "./pdf.min.mjs";
pdfjs.GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.min.mjs", location.href).href;
const RAIL_MAX = ${PDF_RAIL_MAX_PAGES};
const THUMB = ${PAGE_RAIL_THUMB_WIDTH};
const MAX_RANGE_CHUNK = ${PDF_MAX_RANGE_CHUNK};
const wasmUrl = new URL("./wasm/", location.href).href;
const post = (data) => window.parent.postMessage(data, "*");
const rail = document.querySelector(".rail");
const scroll = document.querySelector(".scroll");
const docEl = document.querySelector(".document");
const theme = document.getElementById("theme");
const wantRail = document.body.dataset.rail === "true";
const streamSize = Number(document.body.dataset.streamSize || "0");
const initialPage = Math.max(1, Math.floor(Number(document.body.dataset.initialPage || "1")) || 1);
const pageLabel = document.body.dataset.pageLabel || "{number}";
let pdf = null, docTask = null, sizes = [], current = 1, jumpUntil = 0, width = 0, thumbsArmed = false, firstPainted = false, rangeFailed = false;
const pages = [], thumbs = [], thumbBoxes = [], jobs = new Map(), nearPages = new Set(), knownSizes = new Set();

/** Frees a canvas's backing store now rather than whenever it is collected. */
const release = (canvas) => { canvas.width = 0; canvas.height = 0; };

const sizeBox = (box, n, cssWidth) => {
  const [w, h] = sizes[n - 1];
  box.style.width = Math.floor(cssWidth) + "px";
  box.style.height = Math.floor((cssWidth * h) / w) + "px";
};

const syncPageSize = (n, base) => {
  if (knownSizes.has(n)) return;
  knownSizes.add(n);
  const prev = sizes[n - 1];
  if (prev && Math.abs(prev[0] - base.width) < 0.5 && Math.abs(prev[1] - base.height) < 0.5) return;
  sizes[n - 1] = [base.width, base.height];
  if (pages[n - 1] && width > 0) sizeBox(pages[n - 1], n, width);
  if (thumbBoxes[n - 1]) sizeBox(thumbBoxes[n - 1], n, THUMB);
};

const armThumbs = () => {
  if (thumbsArmed || thumbBoxes.length === 0) return;
  thumbsArmed = true;
  for (const box of thumbBoxes) {
    nearThumbs.observe(box);
    farThumbs.observe(box);
  }
};

/**
 * Draws the page into a fresh canvas and swaps it in only once pdf.js has finished,
 * so a page on screen keeps its last bitmap (stretched to the box) instead of going blank while it re-renders.
 */
const draw = async (box, cssWidth, retry = false) => {
  if (!pdf || cssWidth <= 0 || rangeFailed) return;
  const had = jobs.get(box);
  if (had && had.width === cssWidth) return;
  had?.task?.cancel();
  const job = { width: cssWidth, task: null };
  jobs.set(box, job);
  const n = Number(box.dataset.n);
  let page;
  try {
    page = await pdf.getPage(n);
  } catch (err) {
    if (jobs.get(box) === job) jobs.delete(box);
    if (!rangeFailed && !box.dataset.thumb) {
      rangeFailed = true;
      post({ type: "stella:pdf-error", message: err && err.message ? String(err.message) : "" });
    }
    return;
  }
  if (jobs.get(box) !== job) return;
  const base = page.getViewport({ scale: 1 });
  syncPageSize(n, base);
  const viewport = page.getViewport({ scale: cssWidth / base.width });
  const ratio = retry ? 1 : window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  // Losing a 2D context also erases an already completed page. A restored context
  // starts empty; the intersection and width can both be unchanged on returning.
  const recover = () => {
    if (jobs.get(box) !== job) return;
    jobs.delete(box);
    job.task?.cancel();
    if (retry) {
      if (!box.dataset.thumb && !rangeFailed) {
        rangeFailed = true;
        post({ type: "stella:pdf-error" });
      }
      return;
    }
    if (box.dataset.thumb || nearPages.has(box)) void draw(box, cssWidth, true);
  };
  canvas.addEventListener("contextlost", recover, { once: true });
  try {
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    job.task = page.render({ canvas, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    await job.task.promise;
  } catch {
    recover();
    return release(canvas);
  }
  if (jobs.get(box) !== job) return release(canvas);
  job.task = null;
  // A later eviction is a new incident, not a second failed attempt.
  retry = false;
  const old = box.firstChild;
  if (old) { box.replaceChild(canvas, old); release(old); } else box.appendChild(canvas);
  if (!box.dataset.thumb && !firstPainted) {
    firstPainted = true;
    armThumbs();
    requestAnimationFrame(() => post({ type: "stella:pdf-painted", page: n }));
  }
};

/** Drops a page's bitmap once it is far from view, so a long document holds a few pages' pixels, not all of them. */
const forget = (box) => {
  const job = jobs.get(box);
  job?.task?.cancel();
  jobs.delete(box);
  const canvas = box.firstChild;
  if (canvas) { box.removeChild(canvas); release(canvas); }
};

// The scroll panes are the roots: under the default (viewport) root their clipping cancels rootMargin,
// so a page only began drawing once it was already on screen and showed white until pdf.js finished.
const near = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) { nearPages.add(entry.target); draw(entry.target, width); }
    else nearPages.delete(entry.target);
  }
}, { root: scroll, rootMargin: "100% 0px" });

const far = new IntersectionObserver((entries) => {
  for (const entry of entries) if (!entry.isIntersecting) forget(entry.target);
}, { root: scroll, rootMargin: "300% 0px" });

const nearThumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) if (entry.isIntersecting) draw(entry.target, THUMB);
}, { root: rail, rootMargin: "100% 0px" });

const farThumbs = new IntersectionObserver((entries) => {
  for (const entry of entries) if (!entry.isIntersecting) forget(entry.target);
}, { root: rail, rootMargin: "250% 0px" });

const layoutPages = () => {
  const next = Math.floor(scroll.getBoundingClientRect().width);
  if (next <= 0 || next === width) return;
  // Keep the same part of the page in view when the host changes size (including
  // while a different App fills the window). Pixel offsets belong to the old size.
  const anchor = pages[current - 1];
  const offset = anchor && anchor.offsetHeight ? (scroll.getBoundingClientRect().top - anchor.getBoundingClientRect().top) / anchor.offsetHeight : 0;
  width = next;
  for (let i = 0; i < pages.length; i++) sizeBox(pages[i], i + 1, width);
  if (anchor) scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top + offset * anchor.offsetHeight;
  for (const box of nearPages) draw(box, width);
};

const setCurrent = (n) => {
  if (n === current) return;
  thumbs[current - 1]?.removeAttribute("data-current");
  thumbs[current - 1]?.removeAttribute("aria-current");
  current = n;
  thumbs[n - 1]?.setAttribute("data-current", "true");
  thumbs[n - 1]?.setAttribute("aria-current", "page");
  post({ type: "stella:pdf-page", page: n });
};

/** O(log N) binary search for the topmost page crossing the upper-third line. */
const trackPage = () => {
  if (pages.length === 0) return;
  const line = scroll.getBoundingClientRect().top + scroll.clientHeight / 3;
  let lo = 0, hi = pages.length - 1, found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (pages[mid].getBoundingClientRect().top <= line) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  setCurrent(found + 1);
};

const goTo = (n) => {
  const el = pages[n - 1];
  if (!el) return;
  const top = el.parentElement.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
  jumpUntil = performance.now() + 700;
  setCurrent(n);
  scroll.scrollTo({ top, behavior: "smooth" });
};

let frame = 0;
scroll.addEventListener("scroll", () => {
  if (performance.now() < jumpUntil) return;
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; trackPage(); });
}, { passive: true });

let resizeTimer = 0;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(layoutPages, width === 0 ? 0 : 100);
}).observe(scroll);

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "stella:pdf-goto" && typeof data.page === "number") goTo(data.page);
  if (data.type === "stella:pdf-theme" && typeof data.css === "string") theme.textContent = data.css;
});

class StellaRangeTransport extends pdfjs.PDFDataRangeTransport {
  constructor(length, initialData) {
    super(length, initialData);
    this._aborted = false;
  }
  abort() {
    this._aborted = true;
  }
  requestDataRange(begin, end) {
    const total = Math.max(0, end - begin);
    if (total === 0) {
      this.onDataRange(begin, new Uint8Array(0));
      return;
    }
    if (this._aborted || rangeFailed) return;
    (async () => {
      try {
        // pdf.js takes exactly one onDataRange per request, keyed by its begin offset.
        const range = new Uint8Array(total);
        let cursor = begin;
        while (cursor < end) {
          if (this._aborted || rangeFailed) return;
          const step = Math.min(MAX_RANGE_CHUNK, end - cursor);
          const expectedLen = Math.min(step, Math.max(0, streamSize - cursor));
          const res = await fetch(new URL("./range/" + cursor + "/" + step, location.href).href);
          if (res.status === 409) {
            rangeFailed = true;
            this._aborted = true;
            post({ type: "stella:pdf-stale" });
            return;
          }
          if (!res.ok) throw new Error("PDF range read failed (HTTP " + res.status + ")");
          const buf = await res.arrayBuffer();
          if (this._aborted || rangeFailed) return;
          if (buf.byteLength !== expectedLen) {
            throw new Error("PDF short range read (" + buf.byteLength + " of " + expectedLen + " bytes)");
          }
          range.set(new Uint8Array(buf), cursor - begin);
          cursor += step;
        }
        this.onDataRange(begin, range);
      } catch (err) {
        if (this._aborted || rangeFailed) return;
        rangeFailed = true;
        this._aborted = true;
        const message = err && err.message ? String(err.message) : "";
        post({ type: "stella:pdf-error", message });
        try { docTask?.destroy(); } catch {}
      }
    })();
  }
}

try {
  docTask = streamSize > 0
    ? pdfjs.getDocument({
        range: new StellaRangeTransport(streamSize, null),
        length: streamSize,
        rangeChunkSize: 65536,
        disableAutoFetch: true,
        disableStream: true,
        wasmUrl,
      })
    : pdfjs.getDocument({ url: new URL("./document.pdf", location.href).href, wasmUrl });
  pdf = await docTask.promise;
  const count = Math.max(pdf.numPages, 1);
  const startPage = Math.min(count, initialPage);
  current = startPage;
  // Fetch ONLY page 1 upfront so first readable page is never blocked by N serial getPage() RPCs.
  // Subsequent pages start with page 1's dimensions and refine lazily on first draw if different.
  const firstVp = (await pdf.getPage(1)).getViewport({ scale: 1 });
  knownSizes.add(1);
  for (let n = 1; n <= pdf.numPages; n++) {
    sizes.push([firstVp.width, firstVp.height]);
  }
  // Reveal the page rail before measuring scroll width so pages size to their final width immediately
  // without a post-layout ResizeObserver shift (which also keeps restored initialPage scroll positions exact).
  if (wantRail && count > 1) {
    rail.hidden = false;
  }
  width = Math.floor(scroll.getBoundingClientRect().width);
  const frag = document.createDocumentFragment();
  for (let n = 1; n <= pdf.numPages; n++) {
    const wrap = document.createElement("div");
    wrap.className = "page-wrap";
    const box = document.createElement("div");
    box.className = "page";
    box.dataset.n = String(n);
    if (width > 0) sizeBox(box, n, width);
    wrap.appendChild(box);
    frag.appendChild(wrap);
    pages.push(box);
  }
  docEl.appendChild(frag);
  if (startPage > 1 && pages[startPage - 1]) {
    const el = pages[startPage - 1];
    const top = el.parentElement.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    jumpUntil = performance.now() + 400;
    scroll.scrollTop = top;
  }
  for (const box of pages) {
    near.observe(box);
    far.observe(box);
  }
  if (width > 0 && pages[startPage - 1]) {
    nearPages.add(pages[startPage - 1]);
    void draw(pages[startPage - 1], width);
  }
  if (wantRail && count > 1) {
    const railFrag = document.createDocumentFragment();
    for (let n = 1; n <= Math.min(count, RAIL_MAX); n++) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "rail-page";
      button.setAttribute("aria-label", pageLabel.replace("{number}", String(n)));
      if (n === current) { button.dataset.current = "true"; button.setAttribute("aria-current", "page"); }
      const box = document.createElement("div");
      box.className = "rail-thumb";
      box.dataset.n = String(n);
      box.dataset.thumb = "true";
      sizeBox(box, n, THUMB);
      const label = document.createElement("span");
      label.textContent = String(n);
      button.append(box, label);
      button.addEventListener("click", () => goTo(n));
      railFrag.appendChild(button);
      thumbs.push(button);
      thumbBoxes.push(box);
    }
    rail.appendChild(railFrag);
    // Fallback so rail thumbs still arm even if the start page is scrolled past before finishing
    setTimeout(armThumbs, 180);
  }
  post({ type: "stella:pdf-loaded", numPages: count, page: startPage });
  if (startPage === 1) trackPage();
} catch (error) {
  if (!rangeFailed) {
    post({ type: "stella:pdf-error", message: error && error.message ? String(error.message) : "" });
  }
}
`;

const escapeAttr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export type PdfPageLabels = { pages: string; page: string };

export const pdfPageHtml = (themeCss: string, rail: boolean, labels: PdfPageLabels, streamSizeBytes = 0, initialPage = 1) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style id="theme">${themeCss}</style><style>${PAGE_CSS}</style></head>
<body data-rail="${rail ? "true" : "false"}" data-stream-size="${streamSizeBytes > 0 ? Math.floor(streamSizeBytes) : 0}" data-initial-page="${Math.max(1, Math.floor(initialPage))}" data-page-label="${escapeAttr(labels.page)}"><div class="layout"><nav class="rail" aria-label="${escapeAttr(labels.pages)}" hidden></nav><div class="scroll"><div class="document"></div></div></div>
<script type="module">${PAGE_SCRIPT}</script></body></html>`;

const assetBytesCache = new Map<string, Promise<Uint8Array>>();

export const pdfjsAsset = (name: string): { contentType: string; bytes: Promise<Uint8Array> } | null => {
  const asset = Object.hasOwn(PDFJS_ASSETS, name) ? PDFJS_ASSETS[name]! : null;
  if (!asset) return null;
  let pending = assetBytesCache.get(name);
  if (!pending) {
    pending = Bun.file(asset.path).bytes().catch((error) => {
      assetBytesCache.delete(name);
      throw error;
    });
    assetBytesCache.set(name, pending);
  }
  return { contentType: asset.contentType, bytes: pending };
};

export type PdfRangeRevision = {
  sizeBytes: number;
  modifiedAt: number | null;
};

export type PdfRangeReadResult =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "stale" }
  | { kind: "error"; message: string };

const revisionMatches = (fileSize: number, mtimeMs: number, expected: PdfRangeRevision): boolean =>
  fileSize === expected.sizeBytes && (expected.modifiedAt === null || mtimeMs === expected.modifiedAt);

export const readLocalPdfRange = async (
  filePath: string,
  offset: number,
  length: number,
  expected: PdfRangeRevision,
): Promise<PdfRangeReadResult> => {
  const safeOffset = Math.floor(offset);
  const requestedLen = Math.floor(length);
  if (
    !Number.isFinite(safeOffset) ||
    !Number.isFinite(requestedLen) ||
    safeOffset < 0 ||
    requestedLen < 0 ||
    safeOffset > expected.sizeBytes
  ) {
    return { kind: "error", message: "Invalid PDF byte range" };
  }
  const expectedLen = Math.min(requestedLen, expected.sizeBytes - safeOffset);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const statBefore = await fh.stat();
    if (!revisionMatches(statBefore.size, statBefore.mtimeMs, expected)) {
      return { kind: "stale" };
    }
    if (expectedLen === 0) {
      return { kind: "ok", bytes: new Uint8Array(0) };
    }
    const buf = new Uint8Array(expectedLen);
    let totalRead = 0;
    while (totalRead < expectedLen) {
      const { bytesRead } = await fh.read(buf, totalRead, expectedLen - totalRead, safeOffset + totalRead);
      if (bytesRead <= 0) {
        return { kind: "stale" };
      }
      totalRead += bytesRead;
    }
    const [statAfter, pathStat] = await Promise.all([fh.stat(), stat(filePath)]);
    if (
      !revisionMatches(statAfter.size, statAfter.mtimeMs, expected) ||
      !revisionMatches(pathStat.size, pathStat.mtimeMs, expected) ||
      pathStat.ino !== statBefore.ino
    ) {
      return { kind: "stale" };
    }
    return { kind: "ok", bytes: buf };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { kind: "stale" };
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "error", message };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
};
