/**
 * Ask Stella's own file search: every page stella.sh lists in /llms.txt
 * (product docs, how-to guides, comparisons, pricing, What's New), searched in
 * the browser, and any of them read as markdown from this same site.
 */

type Page = { title: string; path: string; summary: string; words: string[] };

const LINE = /^- \[([^\]]+)\]\((https:\/\/stella\.sh\/[^)\s]*)\)(?::\s*(.*))?$/u;
const STOP = new Set(
  "a an and are as at be by can could do does for from how i in is it me my of on or so stella the to use using what when with you your".split(" "),
);
const MAX_PAGE_CHARS = 9_000;

let pages: Promise<Page[]> | null = null;

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/u)
    .filter((word) => word.length > 1 && !STOP.has(word));

/** The site's path for a stella.sh link, or null for anything else. */
export const sitePath = (url: string): string | null => {
  try {
    const parsed = new URL(url, "https://stella.sh");
    if (parsed.hostname !== "stella.sh" && parsed.origin !== location.origin) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
};

const loadPages = (): Promise<Page[]> =>
  (pages ??= fetch(new URL("/llms.txt", location.origin), { credentials: "omit", redirect: "error" })
    .then((response) => (response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))))
    .then((text) => {
      const found: Page[] = [];
      for (const line of text.split("\n")) {
        const match = line.trim().match(LINE);
        if (!match) continue;
        const path = sitePath(match[2]!);
        if (!path) continue;
        const summary = (match[3] ?? "").trim();
        found.push({ title: match[1]!, path, summary, words: words(`${match[1]} ${match[1]} ${summary} ${path.replace(/[/.-]/gu, " ")}`) });
      }
      return found;
    })
    .catch((error: unknown) => {
      pages = null;
      throw error;
    }));

/** Loads the page list ahead of the first search. */
export const warmSiteSearch = (): void => {
  void loadPages().catch(() => undefined);
};

/** How much of the best matches' pages a search brings along: the best one, and a close second. */
const BEST_PAGE_CHARS = 4_000;
const SECOND_PAGE_CHARS = 2_500;

/**
 * Pages about `query`, best first, as lines the model reads, with the text of the best match (and
 * of a close second) along, so the model answers from one search instead of searching, then reading.
 */
export async function searchSite(query: string): Promise<string> {
  const all = await loadPages();
  const terms = [...new Set(words(query))];
  if (terms.length === 0) return "Search with a few words about the topic.";
  const scored = all
    .map((page) => {
      let score = 0;
      for (const term of terms) {
        const hits = page.words.filter((word) => word === term || (term.length > 3 && word.startsWith(term))).length;
        if (hits > 0) score += 1 + Math.min(hits, 3) * 0.25;
      }
      return { page, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  if (scored.length === 0) return `No stella.sh page matches "${query}". Answer from your docs.`;
  const list = scored
    .map(({ page }) => `- [${page.title}](https://stella.sh${page.path})${page.summary ? `: ${page.summary}` : ""}`)
    .join("\n");
  const [best, next] = scored;
  const included = [
    { entry: best!, chars: BEST_PAGE_CHARS },
    ...(next && next.score >= best!.score * 0.8 ? [{ entry: next, chars: SECOND_PAGE_CHARS }] : []),
  ];
  const texts = await Promise.all(
    included.map(async ({ entry, chars }) => {
      const url = `https://stella.sh${entry.page.path}`;
      const text = await readPage(url, chars).catch(() => null);
      if (!text || text.startsWith("There is no page") || text.startsWith("Only stella.sh")) return null;
      return `# ${entry.page.title} (${url})\n\n${text}`;
    }),
  );
  return [list, ...texts.filter((text): text is string => text !== null)].join("\n\n");
}

/** Pages readable besides those /llms.txt lists: the docs index, its topics and pricing. */
const ALSO_READABLE = /^\/(docs|pricing|llms)\.(md|txt)$|^\/docs\/[a-z0-9-]+\.md$/u;

/** The markdown path for a stella.sh link, if it's one of the site's public pages. */
const readablePath = async (url: string): Promise<string | null> => {
  const path = sitePath(url);
  if (!path || !path.startsWith("/") || path.startsWith("//")) return null;
  const markdown = path.endsWith(".md") || path.endsWith(".txt") ? path : `${path.replace(/\/$/u, "") || "/index"}.md`;
  if (ALSO_READABLE.test(markdown)) return markdown;
  const listed = await loadPages().catch(() => [] as Page[]);
  return listed.some((page) => page.path === markdown) ? markdown : null;
};

/** Reads at most `limit` characters of a response, then stops downloading. */
const readCapped = async (response: Response, limit: number): Promise<{ text: string; clipped: boolean }> => {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", clipped: false };
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > limit) {
      await reader.cancel().catch(() => {});
      return { text: text.slice(0, limit), clipped: true };
    }
  }
  return { text: text + decoder.decode(), clipped: false };
};

/** One stella.sh page as markdown, clipped to what an answer needs. Only the site's own public pages. */
export async function readPage(url: string, limit = MAX_PAGE_CHARS): Promise<string> {
  const path = await readablePath(url);
  if (!path) return "Only stella.sh pages that search_site lists can be read here.";
  const response = await fetch(new URL(path, location.origin), {
    headers: { accept: "text/markdown, text/plain" },
    credentials: "omit",
    redirect: "error",
  }).catch(() => null);
  const type = response?.headers.get("content-type") ?? "";
  if (!response?.ok || !/^text\/(markdown|plain)/u.test(type)) return `There is no page at https://stella.sh${path}.`;
  const { text, clipped } = await readCapped(response, limit);
  return clipped ? `${text}\n\n[…page continues]` : text;
}
