import { NextResponse } from "next/server";

import { catalogApp } from "@stella/contracts/catalog-apps";
import { cleanAskText, cleanInviteCode, INSTALL_GUIDE_PATTERN, inviteDownloadFileName } from "@stella/contracts/install-source";
import { isSharedViewSlug, SHARED_VIEW_PARAM, SHARED_VIEW_REF_PATTERN } from "@stella/contracts/view-share";
import { LATER_ASSETS, RELEASE_ASSETS } from "@/lib/downloads";

const ASSETS: Record<string, string> = {
  ...RELEASE_ASSETS,
  mac: RELEASE_ASSETS["mac-arm64"],
  macos: RELEASE_ASSETS["mac-arm64"],
  win: RELEASE_ASSETS.windows,
};

const LATER_ASSET_CACHE_TTL_MS = 5 * 60 * 1000;
const publishedLaterAssets = new Map<string, number>();

const isLaterAssetPublished = async (target: string): Promise<boolean> => {
  const now = Date.now();
  const cachedUntil = publishedLaterAssets.get(target);
  if (cachedUntil !== undefined && now < cachedUntil) return true;
  const published = await fetch(target, { method: "HEAD" }).then(
    (response) => response.ok,
    () => false,
  );
  if (published) publishedLaterAssets.set(target, now + LATER_ASSET_CACHE_TTL_MS);
  return published;
};

const namedDownload = async (target: string, fileName: string): Promise<Response | null> => {
  const upstream = await fetch(target).catch(() => null);
  if (!upstream?.ok || !upstream.body) return null;
  const headers = new Headers({
    "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
    "content-disposition": `attachment; filename="${fileName}"`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  const length = upstream.headers.get("content-length");
  if (length) headers.set("content-length", length);
  return new Response(upstream.body, { status: 200, headers });
};

export async function GET(
  request: Request,
  { params }: { params: Promise<{ platform: string }> },
): Promise<Response> {
  const { platform } = await params;
  const target = ASSETS[platform.toLowerCase()];

  if (!target) {
    return NextResponse.redirect(new URL("/download", request.url), 302);
  }
  if (LATER_ASSETS.has(target)) {
    const published = await isLaterAssetPublished(target);
    if (!published) return NextResponse.redirect(new URL("/download#linux", request.url), 302);
  }

  // The guide the visitor was reading, the catalog App the download is for, what they asked for in the
  // Ask Stella chat, the shared View or App to take in (with its link's ref) and the Messages invite they
  // came from ride on the launcher's URL; the browser records that URL on the downloaded file, and the app
  // reads it at first run. Only a listed App id (contracts/catalog-apps.ts) is passed on.
  const query = new URL(request.url).searchParams;
  const rawFrom = query.get("from")?.trim().toLowerCase();
  const from = rawFrom && INSTALL_GUIDE_PATTERN.test(rawFrom) ? rawFrom : null;
  const app = catalogApp(query.get("app")?.trim().toLowerCase())?.id ?? null;
  const ask = cleanAskText(query.get("ask"));
  const invite = cleanInviteCode(query.get("invite"));
  const rawShare = query.get(SHARED_VIEW_PARAM)?.trim();
  const share = isSharedViewSlug(rawShare) ? rawShare : null;
  const rawRef = query.get("ref")?.trim().toLowerCase();
  const ref = share && rawRef && SHARED_VIEW_REF_PATTERN.test(rawRef) ? rawRef : null;
  // Windows drops that recorded URL (Mark of the Web) when SmartScreen lets the file run, before the launcher can read
  // it, so a Windows download carrying an invite is served from here under a name that carries it
  // (Stella-invite-<code>.exe); the app finds it in Downloads by that name (contracts/install-source.ts).
  if (invite && target === RELEASE_ASSETS.windows) {
    const named = await namedDownload(target, inviteDownloadFileName(invite));
    if (named) return named;
  }
  if (from || app || ask || share || invite) {
    const url = new URL(target);
    if (from) url.searchParams.set("from", from);
    if (app) url.searchParams.set("app", app);
    if (share) url.searchParams.set(SHARED_VIEW_PARAM, share);
    if (ref) url.searchParams.set("ref", ref);
    if (ask) url.searchParams.set("ask", ask);
    if (invite) url.searchParams.set("invite", invite);
    return NextResponse.redirect(url, 302);
  }
  return NextResponse.redirect(target, 302);
}
