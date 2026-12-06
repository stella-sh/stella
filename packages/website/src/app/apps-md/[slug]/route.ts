import { markdownResponse, renderCatalogAppMarkdown } from "@/lib/agent-pages";
import { appPath, publishedCatalogApps } from "@/lib/catalog-apps";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return publishedCatalogApps().map((app) => ({ slug: app.id }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  const app = publishedCatalogApps().find((entry) => entry.id === slug);
  if (!app) return new Response("Not found", { status: 404 });
  return markdownResponse(renderCatalogAppMarkdown(app), appPath(app.id));
}
