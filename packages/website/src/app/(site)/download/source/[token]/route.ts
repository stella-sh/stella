import { getCloudflareContext } from "@opennextjs/cloudflare";
import { DOWNLOAD_TOKEN_PATTERN, installCarryAddress } from "@stella/contracts/install-carry";
import { readDownloadCarry } from "@/lib/download-carry";

const HEADERS = { "cache-control": "no-store", "x-robots-tag": "noindex" };

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

/**
 * A carry can hold a Messages invite, so tokens (60 bits, only ever made by a download) aren't open to guessing in bulk:
 * each network gets DOWNLOAD_SOURCE_LIMIT's lookups a minute (wrangler.jsonc); an app asks at most three times a boot,
 * and one turned away tries again at its next launch.
 */
const allowed = async (request: Request): Promise<boolean> => {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const limit = (env as Record<string, unknown>).DOWNLOAD_SOURCE_LIMIT as RateLimit | undefined;
    if (!limit || typeof limit.limit !== "function") return true;
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    const key = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
    return (await limit.limit({ key: key || "unknown" })).success;
  } catch {
    return true;
  }
};

/** What a Windows download named Stella-<token>.exe carried (download/[platform]), for the app's first run. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  if (!(await allowed(request))) {
    return Response.json({ error: "busy" }, { status: 429, headers: { ...HEADERS, "retry-after": "60" } });
  }
  const token = (await params).token.toLowerCase();
  const carry = DOWNLOAD_TOKEN_PATTERN.test(token) ? await readDownloadCarry(token) : null;
  if (!carry) return Response.json({ error: "not_found" }, { status: 404, headers: HEADERS });
  return Response.json({ url: installCarryAddress(carry) }, { headers: HEADERS });
}
