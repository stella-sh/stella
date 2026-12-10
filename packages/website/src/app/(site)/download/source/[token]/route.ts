import { DOWNLOAD_TOKEN_PATTERN, installCarryAddress } from "@stella/contracts/install-carry";
import { readDownloadCarry } from "@/lib/download-carry";

const HEADERS = { "cache-control": "no-store", "x-robots-tag": "noindex" };

/** What a Windows download named Stella-<token>.exe carried (download/[platform]), for the app's first run. */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const token = (await params).token.toLowerCase();
  const carry = DOWNLOAD_TOKEN_PATTERN.test(token) ? await readDownloadCarry(token) : null;
  if (!carry) return Response.json({ error: "not_found" }, { status: 404, headers: HEADERS });
  return Response.json({ url: installCarryAddress(carry) }, { headers: HEADERS });
}