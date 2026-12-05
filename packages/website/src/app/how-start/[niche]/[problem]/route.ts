import type { InstallGuide } from "@stella/contracts/install-source";
import { getNiche, getProblemPage, publishedProblemPages } from "@/lib/problems";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return publishedProblemPages().map((page) => ({ niche: page.niche, problem: page.slug }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ niche: string; problem: string }> },
): Promise<Response> {
  const { niche: nicheSlug, problem } = await params;
  const page = getProblemPage(nicheSlug, problem);
  const niche = page ? getNiche(page.niche) : undefined;
  if (!page || !niche) return new Response("Not found", { status: 404 });
  const guide: InstallGuide = {
    id: `${niche.slug}/${page.slug}`,
    title: page.short,
    prompt: page.prompt,
    needsTopModel: niche.needsTopModel === true,
    ...(niche.recommended ? { recommended: niche.recommended } : {}),
  };
  return Response.json(guide, {
    headers: {
      "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
      "X-Robots-Tag": "noindex",
    },
  });
}
