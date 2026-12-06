import { markdownResponse, renderAppsIndexMarkdown } from "@/lib/agent-pages";
import { APPS_INDEX_PATH, CATALOG_APPS_LIVE } from "@/lib/catalog-apps";

export const dynamic = "force-static";

export function GET(): Response {
  if (!CATALOG_APPS_LIVE) return new Response("Not found", { status: 404 });
  return markdownResponse(renderAppsIndexMarkdown(), APPS_INDEX_PATH);
}
