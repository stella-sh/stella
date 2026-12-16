import { SWARM_GUIDE, SWARM_MOMENTS, SWARM_PROMPTS, SWARM_SETUP } from "./pages/swarm";
import { PRICE_LINE } from "@/lib/answers";
import { appDownloadPath, appOpensLine, appPath, liveCatalogApp } from "@/lib/catalog-apps";
import {
  LEARN_DESCRIPTION,
  LEARN_GROUPS,
  LEARN_PATH,
  LEARN_TITLE,
  choreSteps,
  chorePath,
  formatBytes,
  getChoreById,
  sourceLabel,
  type ChoreGuide,
  type ChoreStep,
} from "@/lib/chores";
import { demoText } from "@/lib/demo";
import { runResultMarkdown } from "@/lib/run-results";
import { getSiteUrl } from "@/lib/site-url";
import { guideRun } from "@/lib/task-clips";
import {
  HOW_INDEX_PATH,
  PLATFORM_NAMES,
  getNiche,
  neighbours,
  nicheEntries,
  nicheSections,
  nichePath,
  pageDemo,
  problemPath,
  publishedNiches,
  sharedFaq,
  type GuideEntry,
  type ProblemPage,
} from ".";

const abs = (path: string) => new URL(path, getSiteUrl()).href;
const absLinks = (text: string) => text.replace(/\]\(\//g, `](${getSiteUrl().origin}/`);

export function problemBody(page: ProblemPage, level = 2): string {
  const h = "#".repeat(level);
  if (page === SWARM_GUIDE) {
    return [
      page.answer, "", `${h} Watch xQc Gaming, December 11, 2026`, "",
      ...SWARM_MOMENTS.map((m) => `- [${m.time} — ${m.label}](${m.href})`), "",
      ...page.faq.flatMap(({ q, a }) => [`${h} ${q}`, "", a, ""]),
      `${h} Try parallel tasks in Stella`, "", SWARM_SETUP, "",
      ...SWARM_PROMPTS.flatMap(({ name, text }) => [`**${name}**`, "", `> ${text}`, ""]),
    ].join("\n");
  }
  const lines = [page.answer, ""];
  const steps = page.byHand?.map((line, i) => `${i + 1}. ${line}`);
  if (page.fieldTest && steps) {
    lines.push(`${h} ${page.fieldTest.stepsTitle}`, "", ...steps, "", `${h} What we tested`, "", page.fieldTest.result, "");
  }
  lines.push(`${h} What you get`, "", ...page.gets.map((line) => `- ${line}`), "", `${h} Ask Stella`, "", `> ${page.prompt}`, "");
  const run = guideRun(`${page.niche}/${page.slug}`);
  if (run) lines.push(runResultMarkdown(run, h), "");
  else if (!page.fieldTest) lines.push(`${h} An example chat`, "", demoText(pageDemo(page)), "");
  lines.push(`Works on ${page.platforms.map((p) => PLATFORM_NAMES[p]).join(", ")}.`, "", `${h} Questions`, "");
  for (const item of [...page.faq, ...sharedFaq(page)]) lines.push(`**${item.q}**`, item.a, "");
  if (!page.fieldTest && steps?.length) lines.push(`${h} By hand`, "", ...steps, "");
  const near = neighbours(page, 3);
  if (near.length) lines.push(`${h} Related`, "", ...near.map((other) => `- [${other.h1}](${abs(`${other.path}.md`)})`), "");
  return absLinks(lines.join("\n"));
}

function header(title: string, route: string, tagline: string) {
  return [`# ${title}`, "", `> Markdown version of ${abs(route)} for agents and LLMs.`, `> ${tagline}`, ""].join("\n");
}

export function renderProblemMarkdown(page: ProblemPage): string {
  const app = liveCatalogApp(page.app);
  const get = app
    ? `Get Stella: ${abs(appDownloadPath(app.id, `${page.niche}/${page.slug}`))}. ${appOpensLine(app).replace(app.name, `[${app.name}](${abs(appPath(app.id))})`)}`
    : `Get Stella: ${abs("/download")}.`;
  return `${header(page.h1, problemPath(page), page.description)}\n${problemBody(page).trimEnd()}\n\n${get} ${PRICE_LINE}\n`;
}

const listLine = (entry: GuideEntry) => `- [${entry.h1}](${abs(`${entry.path}.md`)}): ${entry.description}`;

export function renderNicheMarkdown(slug: string): string {
  const niche = getNiche(slug)!;
  const groups = nicheSections(niche)
    .map((group) => `${group.title ? `## ${group.title}\n\n` : ""}${group.pages.map(listLine).join("\n")}`)
    .join("\n\n");
  return `${header(niche.title, nichePath(niche), niche.description)}\n${niche.intro}\n\n${groups}\n`;
}

export function renderHowIndexMarkdown(): string {
  const parts = [
    header(
      "How-to guides",
      HOW_INDEX_PATH,
      "Specific problems answered properly, and Stella (stella.sh) doing them on your computer.",
    ),
  ];
  for (const niche of publishedNiches()) {
    parts.push(`## ${niche.name}`, "", ...nicheEntries(niche.slug).map(listLine), "");
  }
  return `${parts.join("\n").trimEnd()}\n`;
}

export function howLlmsSections(): string[] {
  const lines: string[] = [];
  for (const niche of publishedNiches()) {
    lines.push("", `## How-to: ${niche.name}`, ...nicheEntries(niche.slug).map(listLine));
  }
  return lines;
}

export function howLlmsFull(): string[] {
  const parts = ["# How-to guides", ""];
  for (const niche of publishedNiches()) {
    for (const entry of nicheEntries(niche.slug)) {
      const body = entry.kind === "chat" ? problemBody(entry.page, 3) : choreBody(entry.chore, 3);
      parts.push(`## ${entry.h1}`, "", `Source: ${abs(entry.path)}`, "", body, "");
    }
  }
  return parts;
}

const LANG = { mac: "sh", windows: "powershell" } as const;

function stepLines(steps: ChoreStep[], lang: string): string[] {
  return steps.flatMap((step, i) => [
    `${i + 1}. ${step.text}`,
    ...(step.code ? ["", `   \`\`\`${lang}`, ...step.code.split("\n").map((line) => `   ${line}`), "   \`\`\`", ""] : []),
  ]);
}

export function choreBody(chore: ChoreGuide, level = 2): string {
  const h = "#".repeat(level);
  const lines = [chore.answer, ""];
  for (const os of ["mac", "windows"] as const) {
    lines.push(`${h} ${os === "mac" ? "On a Mac" : "On Windows"}`, "", ...stepLines(choreSteps(chore, os), LANG[os]), "");
  }
  lines.push(`${h} Sample output`, "", chore.proof.text, "");
  for (const file of chore.proof.files) lines.push(`- Download [${file.name}](${file.href}) (${file.kind}, ${formatBytes(file.bytes)})`);
  lines.push("");
  for (const preview of chore.proof.previews) {
    if (preview.kind === "text" && !preview.log) lines.push(`\`${preview.name}\`${preview.sheet ? " (as text)" : ""}:`, "", "\`\`\`", preview.text, "\`\`\`", "");
    if (preview.kind === "list") lines.push(`Inside \`${preview.name}\`:`, "", ...preview.items.map((item) => `- ${item.name} (${formatBytes(item.bytes)})`), "");
  }
  lines.push(`${h} Or ask Stella`, "", `> ${chore.prompt}`, "", `Paste it into Stella (${abs("/download")}).`, "");
  lines.push(`${h} Sources`, "", ...chore.sources.map((href) => `- [${sourceLabel(href)}](${href})`), "");
  const near = neighbours(chore, 3);
  if (near.length) lines.push(`${h} Related`, "", ...near.map((other) => `- [${other.h1}](${abs(`${other.path}.md`)})`), "");
  lines.push(`More chores, step by step: ${abs(`${LEARN_PATH}.md`)}`, "");
  return absLinks(lines.join("\n"));
}

export function renderChoreMarkdown(chore: ChoreGuide): string {
  return `${header(chore.title, chorePath(chore), chore.description)}\n${choreBody(chore).trimEnd()}\n`;
}

export function renderLearnMarkdown(): string {
  const parts = [header(LEARN_TITLE, LEARN_PATH, LEARN_DESCRIPTION)];
  for (const group of LEARN_GROUPS) {
    parts.push(`## ${group.title.replace(/\.$/, "")}`, "");
    for (const id of group.ids) {
      const chore = getChoreById(id)!;
      parts.push(`- [${chore.title}](${abs(`${chorePath(chore)}.md`)}): ${chore.answer}`);
    }
    parts.push("");
  }
  parts.push(`All how-to guides: ${abs(`${HOW_INDEX_PATH}.md`)}`);
  return `${parts.join("\n").trimEnd()}\n`;
}
