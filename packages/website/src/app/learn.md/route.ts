import { LEARN_PATH } from "@/lib/chores";
import { renderLearnMarkdown } from "@/lib/problems/markdown";
import { getSiteUrl } from "@/lib/site-url";

export const dynamic = "force-static";

export function GET(): Response {
  return new Response(renderLearnMarkdown(), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
      Link: `<${new URL(LEARN_PATH, getSiteUrl()).href}>; rel="canonical"`,
    },
  });
}
