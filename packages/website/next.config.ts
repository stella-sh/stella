import type { NextConfig } from "next";
import path from "path";
import { readFileSync } from "fs";
import { MOVED_ANSWER_SLUGS } from "./src/lib/moved-answers";
import { MOVED_FIX_PAGES } from "./src/lib/problems/moved-fix";
import { MERGED_PAGES, REMOVED_AI_PAGES, REMOVED_APP_PAGES, REMOVED_FIX_PAGES, REMOVED_GUIDES, REMOVED_HUBS } from "./src/lib/problems/removed-pages";

const removedByHub = Object.entries(
  REMOVED_GUIDES.reduce<Record<string, string[]>>((hubs, id) => {
    const [hub, guide] = id.split("/");
    (hubs[hub] ??= []).push(guide);
    return hubs;
  }, {}),
);
const GONE_REWRITES = [
  ...REMOVED_HUBS.map((hub) => ({ source: `/how/${hub}/:rest+`, destination: "/gone" })),
  ...removedByHub.flatMap(([hub, guides]) => [
    { source: `/how/${hub}/:guide(${guides.join("|")})/:rest*`, destination: "/gone" },
    { source: `/how/${hub}/:guide(${guides.join("|")}).md`, destination: "/gone" },
  ]),
  { source: `/fix/:page(${REMOVED_FIX_PAGES.join("|")})`, destination: "/gone" },
  { source: `/ai/:slug(${REMOVED_AI_PAGES.join("|")})`, destination: "/gone" },
  { source: `/ai/:slug(${REMOVED_AI_PAGES.join("|")}).md`, destination: "/gone" },
  { source: "/apps", destination: "/gone" },
  { source: "/apps.md", destination: "/gone" },
  { source: `/apps/:slug(${REMOVED_APP_PAGES.join("|")})`, destination: "/gone" },
  { source: `/apps/:slug(${REMOVED_APP_PAGES.join("|")}).md`, destination: "/gone" },
];

const desktopPublicEnv = ((dir: string, mode: string) => {
  const env: Record<string, string> = {};
  for (const name of [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`]) {
    let text = "";
    try {
      text = readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?(VITE_[\w.]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (match) env[match[1]!] = match[2]!.replace(/^(["'`])(.*)\1$/, "$2");
    }
  }
  for (const [key, value] of Object.entries(process.env)) if (key.startsWith("VITE_") && value !== undefined) env[key] = value;
  return env;
})(path.resolve(__dirname, "../desktop-rune"), process.env.NODE_ENV || "production");
const stellaBackendUrl = (
  process.env.NEXT_PUBLIC_STELLA_BACKEND_URL ||
  desktopPublicEnv.VITE_STELLA_BACKEND_URL ||
  ""
)
  .trim()
  .replace(/\/+$/, "");
const publicTurnstileSiteKey =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
  desktopPublicEnv.VITE_TURNSTILE_SITE_KEY;

const REVALIDATING_ASSET_CACHE =
  "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800";
const REVALIDATING_FONT_CACHE =
  "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800";
const IMMUTABLE_ASSET_CACHE = "public, max-age=31536000, immutable";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    cssChunking: "strict",
    // Two root layouts (app/(site) in English, app/[locale]); unknown URLs render app/global-not-found.tsx.
    globalNotFound: true,
  },
  env: {
    ...(stellaBackendUrl
      ? { NEXT_PUBLIC_STELLA_BACKEND_URL: stellaBackendUrl }
      : {}),
    ...(publicTurnstileSiteKey
      ? { NEXT_PUBLIC_TURNSTILE_SITE_KEY: publicTurnstileSiteKey }
      : {}),
  },
  webpack(config) {
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
  turbopack: {
    root: path.resolve(__dirname, "../.."),
  },
  images: {
    formats: ["image/avif", "image/webp"],
    qualities: [75, 82],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.fal.media",
      },
    ],
    minimumCacheTTL: 31536000,
  },
  async redirects() {
    return [
      { source: "/agents", destination: "/one-chat", permanent: true },
      { source: "/agents.md", destination: "/one-chat.md", permanent: true },
      { source: "/go", destination: "/pricing", statusCode: 301 },
      { source: "/slack", destination: "/crew", permanent: true },
      { source: "/dmca", destination: "/copyright", permanent: true },
      ...Object.entries(MOVED_ANSWER_SLUGS).flatMap(([from, to]) => [
        { source: `/ai/${from}`, destination: `/ai/${to}`, permanent: true },
        { source: `/ai/${from}.md`, destination: `/ai/${to}.md`, permanent: true },
      ]),
      ...Object.entries(MOVED_FIX_PAGES).map(([from, to]) => ({
        source: `/fix/${from}`,
        destination: to,
        permanent: true,
      })),
      { source: "/fix", destination: "/how", permanent: true },
      ...REMOVED_HUBS.flatMap((hub) => [
        { source: `/how/${hub}`, destination: "/how", permanent: true },
        { source: `/how/${hub}.md`, destination: "/how.md", permanent: true },
      ]),
      ...Object.entries(MERGED_PAGES).flatMap(([from, to]) => [
        { source: from, destination: to, permanent: true },
        ...(from.startsWith("/how/") || from.startsWith("/ai/") || from.startsWith("/apps/") ? [{ source: `${from}.md`, destination: `${to}.md`, permanent: true }] : []),
      ]),
    ];
  },
  async rewrites() {
    return {
      beforeFiles: GONE_REWRITES,
      afterFiles: [
        { source: "/ai/:slug([a-z0-9-]+).md", destination: "/ai-md/:slug" },
        { source: "/apps/:slug([a-z0-9-]+).md", destination: "/apps-md/:slug" },
        { source: "/docs/:topic([a-z0-9-]+).md", destination: "/docs-md/:topic" },
        { source: "/how/:niche([a-z0-9-]+)/:problem([a-z0-9-]+).md", destination: "/how-md/:niche/:problem" },
        { source: "/how/:niche([a-z0-9-]+)/:problem([a-z0-9-]+)/start.json", destination: "/how-start/:niche/:problem" },
        { source: "/how/:niche([a-z0-9-]+).md", destination: "/how-md/:niche" },
        ...(stellaBackendUrl
          ? [
              {
                source: "/chat-app/u/:fork/:tree/:path*",
                destination: `${stellaBackendUrl}/web-renderer/:fork/:tree/:path*`,
              },
            ]
          : []),
      ],
    };
  },
  async headers() {
    return [
      {
        source: "/challenge",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/chat",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        source: "/chat-app/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        source: "/chat-app/assets/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/chat-app/u/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source:
          "/:asset(stella-logo|stella-logo-ui).:ext(png|jpg|svg)",
        headers: [{ key: "Cache-Control", value: REVALIDATING_ASSET_CACHE }],
      },
      {
        source: "/:asset(icon|apple-icon|og).png",
        headers: [{ key: "Cache-Control", value: REVALIDATING_ASSET_CACHE }],
      },
      {
        source: "/favicon.ico",
        headers: [{ key: "Cache-Control", value: REVALIDATING_ASSET_CACHE }],
      },
      {
        source:
          "/:folder(mock-app-icons|app-mocks|demos)/:path*.:ext(png|jpg|jpeg|webp|avif|svg)",
        headers: [{ key: "Cache-Control", value: REVALIDATING_ASSET_CACHE }],
      },
      {
        source: "/:folder(og|clips|proof|landing)/:path*",
        headers: [{ key: "Cache-Control", value: REVALIDATING_ASSET_CACHE }],
      },
      {
        source: "/how-files/:path*",
        headers: [
          { key: "Cache-Control", value: REVALIDATING_ASSET_CACHE },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Robots-Tag", value: "noindex" },
          { key: "Content-Disposition", value: "attachment" },
          { key: "Content-Security-Policy", value: "default-src 'none'; sandbox; frame-ancestors 'none'" },
        ],
      },
      {
        source: "/landing/redesign-fonts/:path*",
        headers: [{ key: "Cache-Control", value: REVALIDATING_FONT_CACHE }],
      },
      {
        source: "/whats-new/demos/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=600" }],
      },
      {
        source: "/whats-new/demos/:file.js",
        headers: [{ key: "Cache-Control", value: IMMUTABLE_ASSET_CACHE }],
      },
    ];
  },
};

export default nextConfig;
