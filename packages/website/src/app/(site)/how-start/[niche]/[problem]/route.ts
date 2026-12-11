import type { InstallGuide } from "@stella/contracts/install-source";
import { getChore } from "@/lib/chores";
import { getNiche, getProblemPage, publishedEntries } from "@/lib/problems";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return publishedEntries().map((entry) => ({ niche: entry.niche, problem: entry.slug }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ niche: string; problem: string }> },
): Promise<Response> {
  const { niche: nicheSlug, problem } = await params;
  const chore = getChore(nicheSlug, problem);
  const page = chore ? undefined : getProblemPage(nicheSlug, problem);
  const niche = getNiche(nicheSlug);
  if ((!page && !chore) || !niche) return new Response("Not found", { status: 404 });
  const guide: InstallGuide = {
    id: `${niche.slug}/${problem}`,
    title: chore ? chore.title : page!.short,
    prompt: chore ? chore.prompt : page!.prompt,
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
