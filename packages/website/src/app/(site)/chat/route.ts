import fs from "node:fs";
import path from "node:path";
import { getSiteUrl } from "@/lib/site-url";
import { buildChatFrameBootScript, CHAT_FRAME_ID } from "./chat-frame-source";
import { STELLA_X_HANDLE } from "@/lib/social-metadata";

export const dynamic = "force-static";

const TITLE = "Chat with Stella | Stella";
const DESCRIPTION =
  "Use Stella from the web, on your own AI or through your connected computers.";
const OG_IMAGE_ALT =
  "Stella — your personal AI assistant in your browser, on desktop, and on mobile.";

type ChatAppHints = {
  preconnect: string | null;
  styles: string[];
  scripts: string[];
};

const readChatAppHints = (): ChatAppHints => {
  try {
    const html = fs.readFileSync(
      path.join(process.cwd(), "public", "chat-app", "index.html"),
      "utf8",
    );
    const preconnect =
      /<link\s+rel="preconnect"\s+href="([^"]+)"/i.exec(html)?.[1] ?? null;
    const toChatAppPath = (ref: string) =>
      ref.startsWith("./") ? `/chat-app/${ref.slice(2)}` : ref;
    const styles = [
      ...html.matchAll(/<link\s+rel="stylesheet"\s+href="(\.\/assets\/[^"]+\.css)"/gi),
    ].map((match) => toChatAppPath(match[1]!));
    const scripts = [
      ...html.matchAll(
        /<link\s+rel="modulepreload"\s+crossorigin\s+href="(\.\/assets\/[^"]+\.js)"/gi,
      ),
    ].map((match) => toChatAppPath(match[1]!));
    return { preconnect, styles, scripts };
  } catch {
    return { preconnect: null, styles: [], scripts: [] };
  }
};

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const THEME_SCRIPT = `(() => {
  var dark = true;
  try {
    var themeId = localStorage.getItem("stella-theme-id");
    var mode = localStorage.getItem("stella-color-mode") || "system";
    if (themeId === "pearl" || themeId === "light") dark = false;
    else if (themeId !== "noir" && themeId !== "dark") {
      if (mode === "light") dark = false;
      else if (mode === "system" && window.matchMedia && !window.matchMedia("(prefers-color-scheme: dark)").matches) dark = false;
    }
  } catch (e) {}
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();`;


const STYLE = `html,body{margin:0;height:100%;overflow:hidden;background:#0f0f0d;color-scheme:dark}
html[data-theme="light"],html[data-theme="light"] body{background:#fdfdfb;color-scheme:light}
#${CHAT_FRAME_ID}{position:fixed;inset:0;display:block;width:100%;height:100dvh;border:0;background:transparent}`;

const renderChatShell = () => {
  const site = getSiteUrl();
  const canonical = new URL("/chat", site).href;
  const ogImage = new URL("/og.png", site).href;
  const hints = readChatAppHints();
  const bootScript = buildChatFrameBootScript(hints.styles, hints.scripts);
  const meta = (attribute: "name" | "property", key: string, content: string) =>
    `<meta ${attribute}="${key}" content="${escapeHtml(content)}">`;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(TITLE)}</title>`,
    meta("name", "description", DESCRIPTION),
    meta("name", "application-name", "Stella"),
    meta("name", "robots", "index, follow"),
    `<link rel="canonical" href="${canonical}">`,
    ...(hints.preconnect
      ? [`<link rel="preconnect" href="${escapeHtml(hints.preconnect)}" crossorigin="anonymous">`]
      : []),
    meta("property", "og:title", TITLE),
    meta("property", "og:description", DESCRIPTION),
    meta("property", "og:url", canonical),
    meta("property", "og:site_name", "Stella"),
    meta("property", "og:locale", "en_US"),
    meta("property", "og:type", "website"),
    meta("property", "og:image", ogImage),
    meta("property", "og:image:width", "1200"),
    meta("property", "og:image:height", "630"),
    meta("property", "og:image:alt", OG_IMAGE_ALT),
    meta("name", "twitter:card", "summary_large_image"),
    meta("name", "twitter:site", STELLA_X_HANDLE),
    meta("name", "twitter:title", TITLE),
    meta("name", "twitter:description", DESCRIPTION),
    meta("name", "twitter:image", ogImage),
    meta("name", "twitter:image:alt", OG_IMAGE_ALT),
    '<link rel="icon" href="/favicon.ico" sizes="16x16">',
    '<link rel="icon" href="/icon.png" type="image/png" sizes="192x192">',
    '<link rel="apple-touch-icon" href="/apple-icon.png" sizes="180x180">',
    '<link rel="manifest" href="/manifest.webmanifest">',
    `<script>${THEME_SCRIPT}</script>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    `<iframe id="${CHAT_FRAME_ID}" title="Stella chat" allow="microphone; clipboard-read; clipboard-write; geolocation; web-share"></iframe>`,
    `<script>${bootScript}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
};

export function GET() {
  return new Response(renderChatShell(), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
