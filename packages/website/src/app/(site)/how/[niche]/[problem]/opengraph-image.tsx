import { SWARM_GUIDE } from "@/lib/problems/pages/swarm";
import { getChore } from "@/lib/chores";
import { getNiche, getProblemPage, pageDemo, publishedEntries } from "@/lib/problems";
import { OG_SIZE, ogChat, problemOgImage } from "@/lib/problems/og";

export const size = OG_SIZE;
export const contentType = "image/png";
export const alt = "A Stella how-to guide";
export const dynamicParams = false;

export function generateStaticParams() {
  return publishedEntries().map((entry) => ({ niche: entry.niche, problem: entry.slug }));
}

export default async function Image({ params }: { params: Promise<{ niche: string; problem: string }> }) {
  const { niche, problem } = await params;
  const chore = getChore(niche, problem);
  if (chore) {
    return problemOgImage({ eyebrow: `${getNiche(chore.niche)?.name} guide`, headline: chore.title, note: "Mac and Windows steps" });
  }
  const page = getProblemPage(niche, problem)!;
  if (page === SWARM_GUIDE) {
    return problemOgImage({ eyebrow: "Claude Code and Roblox Studio", headline: page.h1, note: "What “swarm it” means, with a playable example" });
  }
  return problemOgImage({
    eyebrow: `${getNiche(page.niche)?.name} guide`,
    headline: page.h1,
    note: "Just ask Stella",
    chat: ogChat(pageDemo(page)),
  });
}
