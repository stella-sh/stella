import { NextResponse } from "next/server";

import { downloadToken, installCarryQuery, windowsDownloadFileName } from "@stella/contracts/install-carry";
import { keepDownloadCarry } from "@/lib/download-carry";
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

/** The launcher's own bytes (same file, same signature), saved under the name that carries the download. */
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

  const carry = installCarryQuery(new URL(request.url).searchParams);
  const fallback = new URL("/download", request.url);
  fallback.search = carry ?? "";
  if (!target) {
    return NextResponse.redirect(fallback, 302);
  }
  if (LATER_ASSETS.has(target)) {
    const published = await isLaterAssetPublished(target);
    if (!published) {
      fallback.hash = "linux";
      return NextResponse.redirect(fallback, 302);
    }
  }

  // What the download is for (the guide or page it came from, the catalog App, the shared View or App with its link's
  // ref, and what was asked in the Ask Stella chat) rides on the launcher's address; the browser records that address on
  // the file, and the app reads it at first run. Only checked values go on (contracts/install-carry.ts).
  if (!carry) return NextResponse.redirect(target, 302);
  // Windows drops that record when the launcher first runs, so a Windows download is also saved as Stella-<token>.exe,
  // with the carry kept here under the token for the app to ask for (download/source/[token]).
  if (target === RELEASE_ASSETS.windows) {
    const token = await downloadToken(carry);
    if (await keepDownloadCarry(token, carry)) {
      const named = await namedDownload(target, windowsDownloadFileName(token));
      if (named) return named;
    }
  }
  const url = new URL(target);
  url.search = carry;
  return NextResponse.redirect(url, 302);
}
