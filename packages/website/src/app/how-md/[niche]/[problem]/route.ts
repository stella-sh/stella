import { chorePath, getChore } from "@/lib/chores";
import { getProblemPage, problemPath, publishedEntries } from "@/lib/problems";
import { renderChoreMarkdown, renderProblemMarkdown } from "@/lib/problems/markdown";
import { getSiteUrl } from "@/lib/site-url";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return publishedEntries().map((entry) => ({ niche: entry.niche, problem: entry.slug }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ niche: string; problem: string }> }) {
  const { niche, problem } = await params;
  const chore = getChore(niche, problem);
  const page = chore ? undefined : getProblemPage(niche, problem);
  if (!chore && !page) return new Response("Not found", { status: 404 });
  const body = chore ? renderChoreMarkdown(chore) : renderProblemMarkdown(page!);
  const path = chore ? chorePath(chore) : problemPath(page!);
  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
      Link: `<${new URL(path, getSiteUrl()).href}>; rel="canonical"`,
    },
  });
}
