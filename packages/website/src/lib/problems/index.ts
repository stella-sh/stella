import { PRICE_LINE, plainText, softwareApplicationJsonLd } from "@/lib/answers";
import { CHORE_GUIDES, choreId, chorePath, type ChoreGuide } from "@/lib/chores";
import { demoFrom, type DemoStep } from "@/lib/demo";
import { assertProblemPages } from "./gate";
import { NICHES, getNiche } from "./niches";
import { ALL_PROBLEM_PAGES } from "./pages";
import type { Faq, Niche, Platform, ProblemPage } from "./types";

export type { Niche, ProblemPage } from "./types";
export { NICHES, getNiche };

const ALL_PAGES = ALL_PROBLEM_PAGES;

export const HOW_INDEX_PATH = "/how";

let checked: ProblemPage[] | null = null;

export function publishedProblemPages(): ProblemPage[] {
  if (!checked) {
    assertProblemPages(ALL_PAGES, NICHES, CHORE_GUIDES);
    checked = ALL_PAGES.filter((page) => !page.draft);
  }
  return checked;
}

/** Step-by-step chore guides (Mac and Windows steps plus a real sample output), checked with the chat guides. */
export function publishedChores(): ChoreGuide[] {
  publishedProblemPages();
  return CHORE_GUIDES;
}

type EntryBase = {
  id: string;
  niche: string;
  slug: string;
  path: string;
  h1: string;
  title: string;
  description: string;
  lede: string;
  searchPhrases: string[];
  lastChecked: string;
};

/** Anything listed under /how: a chat guide (`page`) or a step-by-step chore guide (`chore`). */
export type GuideEntry = (EntryBase & { kind: "chat"; page: ProblemPage }) | (EntryBase & { kind: "steps"; chore: ChoreGuide });

const pageEntry = (page: ProblemPage): GuideEntry => ({
  kind: "chat",
  id: `${page.niche}/${page.slug}`,
  niche: page.niche,
  slug: page.slug,
  path: problemPath(page),
  h1: page.h1,
  title: page.title,
  description: page.description,
  lede: page.lede,
  searchPhrases: page.searchPhrases,
  lastChecked: page.lastChecked,
  page,
});

const choreEntry = (chore: ChoreGuide): GuideEntry => ({
  kind: "steps",
  id: choreId(chore),
  niche: chore.niche,
  slug: chore.slug,
  path: chorePath(chore),
  h1: chore.title,
  title: chore.title,
  description: chore.description,
  lede: chore.description,
  searchPhrases: chore.searchPhrases,
  lastChecked: chore.lastChecked,
  chore,
});

let entries: GuideEntry[] | null = null;

export function publishedEntries(): GuideEntry[] {
  entries ??= [...publishedProblemPages().map(pageEntry), ...publishedChores().map(choreEntry)];
  return entries;
}

export const getEntryById = (id: string) => publishedEntries().find((entry) => entry.id === id);

export function publishedNiches(): Niche[] {
  const all = publishedEntries();
  return NICHES.filter((niche) => all.some((entry) => entry.niche === niche.slug));
}

export function nichePages(niche: string): ProblemPage[] {
  return publishedProblemPages().filter((page) => page.niche === niche);
}

export function nicheEntries(niche: string): GuideEntry[] {
  return publishedEntries().filter((entry) => entry.niche === niche);
}

export function nicheSections(niche: Niche): { title?: string; pages: GuideEntry[] }[] {
  const pages = nicheEntries(niche.slug);
  if (!niche.sections?.length) return [{ pages }];
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const placed = new Set<string>();
  const groups: { title?: string; pages: GuideEntry[] }[] = niche.sections.map((section) => ({
    title: section.title,
    pages: section.slugs.flatMap((slug) => {
      const page = bySlug.get(slug);
      if (!page || placed.has(slug)) return [];
      placed.add(slug);
      return [page];
    }),
  }));
  const rest = pages.filter((page) => !placed.has(page.slug));
  if (rest.length) groups.push({ title: "Other guides.", pages: rest });
  return groups.filter((group) => group.pages.length);
}

export function pageDemo(page: ProblemPage): DemoStep[] {
  return demoFrom({ prompt: page.prompt, ...page.demo });
}

export function getProblemPage(niche: string, slug: string) {
  return publishedProblemPages().find((page) => page.niche === niche && page.slug === slug);
}

export const problemPath = (page: ProblemPage) => `${HOW_INDEX_PATH}/${page.niche}/${page.slug}`;
export const nichePath = (niche: Niche | string) =>
  `${HOW_INDEX_PATH}/${typeof niche === "string" ? niche : niche.slug}`;

export function getProblemById(id: string) {
  const [niche, slug] = id.split("/");
  return getProblemPage(niche, slug);
}

/** Related guides first (in the order given), then the rest of the hub. */
export function neighbours(page: { niche: string; slug: string; related: string[] }, limit = 6): GuideEntry[] {
  const self = `${page.niche}/${page.slug}`;
  const out: GuideEntry[] = [];
  const add = (other: GuideEntry | undefined) => {
    if (other && other.id !== self && !out.includes(other)) out.push(other);
  };
  page.related.forEach((id) => add(getEntryById(id)));
  nicheEntries(page.niche).forEach(add);
  return out.slice(0, limit);
}

export const GUIDE_LABEL = "Just ask Stella";

export const FREE_LINE = "Free. Use your own AI, or a free one.";

/** Added to a guide's own "Is Stella free?" answer, so every guide says what the visitor brings. */
const OWN_AI_NOTE = "Stella itself is free and runs on your own AI: your ChatGPT, Claude or Gemini plan, an API key, a local model or a free Gemini key from Google.";

export const PLATFORM_NAMES: Record<Platform, string> = {
  windows: "Windows",
  mac: "Mac",
  linux: "Linux",
};

export function sharedFaq(page: ProblemPage): Faq[] {
  return [{ q: "Is Stella free?", a: page.costNote ? `${page.costNote} ${OWN_AI_NOTE}` : `Yes. ${PRICE_LINE}` }];
}

export const formatDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function problemJsonLd(page: ProblemPage, site: URL) {
  const niche = getNiche(page.niche)!;
  const url = new URL(problemPath(page), site).href;
  const faq = [...page.faq, ...sharedFaq(page)];
  return [
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "How-to", item: new URL(HOW_INDEX_PATH, site).href },
        { "@type": "ListItem", position: 3, name: niche.name, item: new URL(nichePath(niche), site).href },
        { "@type": "ListItem", position: 4, name: page.short, item: url },
      ],
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      "@id": `${url}#faq`,
      url,
      mainEntity: faq.map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: plainText(item.a) },
      })),
    },
    softwareApplicationJsonLd(site, page.description),
  ];
}
