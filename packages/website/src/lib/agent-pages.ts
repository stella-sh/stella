import { NATIVE_NAMES, PREFIXED_LOCALES, localizeHref } from "@/i18n/config";
import {
  noteProduct,
  noteText,
  noteTitle,
  releaseDayLabel,
  releaseDays,
  stellaReleases,
  type StellaReleaseNote,
} from "@stella/contracts/stella-releases";
import { ANSWER_GROUPS, ANSWER_PAGES, FAQ, LEGACY_LINE, NO_PLAN_LINE, PAID_LINE, PRICE_LINE, answerTitle, plainText, type AnswerPage, type CompareVisual } from "@/lib/answers";
import { clipPath } from "@/lib/task-clips";
import { renderEnginesMarkdown } from "@/lib/engines";
import {
  LEGAL_TITLES,
  PRIVACY_POLICY,
  TERMS_OF_SERVICE,
  COPYRIGHT_POLICY,
} from "@/lib/legal-text";
import { BUDGET_COVERS, INCLUDED_IN_EVERY_PLAN, PLAN_CATALOG, SOLD_PLAN_ORDER, planPriceLabel } from "@/lib/plans";
import { planMatrixMarkdown } from "@/lib/plan-matrix";
import { runResultMarkdown } from "@/lib/run-results";
import { howLlmsFull, howLlmsSections } from "@/lib/problems/markdown";
import { PRODUCT_DOCS, renderProductDoc } from "@/lib/product-docs";
import { getSiteUrl } from "@/lib/site-url";
import {
  APPS_DESCRIPTION,
  APPS_INDEX_PATH,
  APPS_TITLE,
  appDownloadPath,
  appGuideId,
  appOpensLine,
  appPath,
  liveCatalogApp,
  platformNames,
  publishedCatalogApps,
  type CatalogAppEntry,
} from "@/lib/catalog-apps";

const MARKDOWN_HEADERS: HeadersInit = {
  "Content-Type": "text/markdown; charset=utf-8",
  "Cache-Control":
    "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
};

/** A Markdown response; with `canonicalPath`, a Link header names the HTML page it mirrors as canonical. */
export function markdownResponse(body: string, canonicalPath?: string): Response {
  if (!canonicalPath) return new Response(body, { status: 200, headers: MARKDOWN_HEADERS });
  const headers = new Headers(MARKDOWN_HEADERS);
  headers.set("Link", `<${new URL(canonicalPath, getSiteUrl()).href}>; rel="canonical"`);
  return new Response(body, { status: 200, headers });
}

function abs(path: string): string {
  return new URL(path, getSiteUrl()).href;
}

function header(title: string, route: string, ...taglines: string[]): string {
  const lines = [
    `# ${title}`,
    "",
    `> Markdown version of ${abs(route)} for agents and LLMs.`,
  ];
  for (const tagline of taglines) lines.push(`> ${tagline}`);
  lines.push("");
  return lines.join("\n");
}

const HOME_MD = `${header(
  "Stella — your personal assistant",
  "/",
  "Give Stella a task and keep moving. It can work with your computer, browser, files, and apps.",
)}
Stella is your personal AI assistant, available in your browser, desktop app,
and mobile app. Keep one ongoing conversation while Stella works on tasks in
the background. ${PRICE_LINE}

## One chat for everything
No more juggling threads. Fire off a plan, a file, a message, and a background
task at once — they all flow into the same conversation and come back together.

## Stella can drive your computer
Keep working in one window while Stella moves through another — clicking,
typing, and finishing real tasks in your actual apps.

## Text Stella
Take Stella with you. Chat and keep up with your tasks from the mobile app,
wherever you are.

## Files are first-class work
Ask once. Stella creates editable reports, spreadsheets, decks, and PDFs ready
for the apps you already use (Word, Excel, PowerPoint, PDF).

## Choose your tools
Use the ChatGPT, Claude or Gemini plan you already have, or your own keys and models.

Plans: your ChatGPT plan (Sign in with ChatGPT), your Claude plan (through Claude Code), your Google AI Pro or Ultra plan for Gemini (Sign in with Google).
Models & providers: OpenAI, Anthropic, Google, xAI, DeepSeek, Moonshot AI.

## Explore
- Learn More: ${abs("/learn-more.md")}
- One chat: ${abs("/one-chat.md")}
- Voice: ${abs("/voice.md")}
- Product docs (how each feature works): ${abs("/docs.md")}
- Pricing: ${abs("/pricing.md")}
- Stella compared and explained: ${abs("/ai.md")}
- How-to guides: ${abs("/how.md")}
- What's New: ${abs("/learn-more/whats-new.md")}
`;

const ONE_CHAT_MD = `${header(
  "One chat — everything in it",
  "/one-chat",
  "Other chat apps spread your life across a dozen threads. Stella is one ongoing conversation — ask, follow up, get results, come back tomorrow. It's all right here.",
)}
## Everything you ask lives in one place
Most chatbots want a fresh thread for every question, so your history ends up
scattered and the context goes with it. In Stella there's just one
conversation. The trip you planned last week, the email from this morning, the
thing you're about to ask — same place, same Stella.

## Work runs in the background. Your chat stays open
Ask for something big and Stella gets going on it without freezing the
conversation. Keep typing, ask something else, step away — she brings the
result back into the same chat the moment it's ready.

## No threads. So nothing falls between them
There's no hunting for the chat where you asked that thing. Follow-ups,
results, reminders, and scheduled work all land in the one conversation you
already have — with the context still intact.

## Use the plan you already have
Stella runs on the ChatGPT, Claude or Gemini plan you already pay for: sign in
with ChatGPT or Google, or use your Claude plan through Claude Code. Your own key or a local
model works too. ${PRICE_LINE}

## Pictures, voice, and more — with Stella Cloud
Ask Stella to make an image, a video, a song, or a spoken reading, and she just
does it. It runs on the house models with nothing extra to wire up, and it
comes with Stella Cloud.

## Ask once. Keep talking
One ongoing chat, with the work happening behind it — on your ChatGPT,
Claude or Gemini plan, an API key or a local model. See ${abs("/pricing.md")} for plans.
`;

const VOICE_MD = `${header(
  "Voice — talk to Stella out loud",
  "/voice",
  "Speak instead of type, or just say \u201cHey Stella.\u201d Your words turn into text the moment you stop talking.",
)}
## Your voice becomes text instantly
Start dictation and talk. Your words appear in the composer as you speak.

## From any app
Dictation types into Stella's own message box, not into other apps. With
another app in front, the dictation shortcut (tap Option on a Mac, Ctrl+M on
Windows and Linux) opens Stella's desktop companion; press it again and what
you said goes to Stella. Compared with Wispr Flow and Handy: ${abs("/ai/wispr-flow-alternative.md")}

## It works on every computer
Use dictation in the desktop app on Mac, Windows and Linux, and in the phone app.
On Windows and Linux it is transcribed on your computer by Stella's own engine
when you are signed out or on Free; on a Mac, by Apple's on-device speech
recognition. On Stella Cloud it uses Stella's cloud dictation.

## Just say "Hey Stella"
Flip on the wake word and start talking with no clicking and no keyboard. It
listens for "Hey Stella" right on your computer, stays off until you turn it on,
and steps back the moment you say "bye."

## Have a real conversation
Talk back and forth like a phone call. Stella hears you in real time, answers
out loud, and can even take a look at your screen when you ask her to.

Live conversation comes with Stella Cloud, or runs on your own OpenAI or xAI
key; read-aloud comes with Stella Cloud. Dictation and "Hey Stella" are on every plan — turning your speech
into text is never gated. See ${abs("/pricing.md")}.
`;

const PRICING_MD = `${header(
  "Pricing — free on your own AI",
  "/pricing",
  "Stella is free and runs on your own AI. Stella Cloud, $20 a month, keeps it working with your computer off.",
)}
## Plans
${SOLD_PLAN_ORDER.map((id) => `- **${PLAN_CATALOG[id].label}** — ${planPriceLabel(id)}, ${PLAN_CATALOG[id].tagline.toLowerCase()}. Includes: ${PLAN_CATALOG[id].includes.join("; ")}.`).join("\n")}

Stella doesn't sell AI or include a model in either plan: you bring one.

## What the AI costs
- **A plan you already have** (ChatGPT, Claude, or Gemini on Google AI Pro or Ultra): nothing extra. Use counts against that plan; Stella adds no charge or limit of its own.
- **A free Gemini API key** from Google AI Studio: free tier with Gemini 4 Hydrogen and Google's rate limits. Google may use what you send to improve its products. Works on desktop, phone, web and in the cloud.
- **Gemini with your Google account**, on the desktop app only: Google's free plan, Gemini 4 Hydrogen with a weekly limit Google sets. Not part of Stella Cloud.
- **OpenRouter's free models**: about 50 requests a day, set by OpenRouter. Works on desktop, phone and web.
- **A local model** (Ollama, LM Studio and other local servers): free; runs on your own hardware.
- **An API key** (OpenRouter, Anthropic, OpenAI, Google, xAI and more): the provider bills you for what you use; Stella adds nothing.

Free options are set by Google, OpenRouter and the model makers and can change. How to connect each: ${abs("/docs/connect-your-ai.md")}.

## What Stella Cloud's allowance pays for
One monthly allowance pays for what Stella runs on its own servers, in any mix:

${BUDGET_COVERS.map((item) => `- ${item}`).join("\n")}

5-hour and weekly limits pace it across the month. At a limit, that work pauses until the reset; extra credit keeps it going. Work on your own AI never touches it.

## Every plan includes
${INCLUDED_IN_EVERY_PLAN.map((item) => `- ${item}`).join("\n")}

## Plus, Pro and Max
These plans are no longer sold. Whoever subscribes to one keeps it unchanged (Stella's own models, usage and price) for as long as they stay subscribed. Cancelling moves the account to Free; Stella Cloud can be taken any time.

## Choose Stella and get started
${PRICE_LINE} No credit card. Download Stella at ${abs("/download")}.
`;

const LEARN_MORE_MD = `${header(
  "Learn More — Stella, in detail",
  "/learn-more",
)}
Your personal AI assistant, available in your browser, desktop app, and mobile app. Ask once, keep
talking, and Stella figures out which app, file, browser, model, or tool should
handle the work. Background tasks report progress inline without making you
manage separate threads.

## One assistant, wherever you are
Stella works with your files, apps, and browser to help you get things done. You can use Stella for research, writing, spreadsheets, PDFs, Word
documents, browser tasks, computer control, image generation, video and 3D
workflows, media prompts, scheduling, reminders, dictation, realtime voice, and
connected apps. Keep your work in one conversation, whether you use Stella in your browser,
on your desktop, or on your phone.

## You keep talking in the same place
Most AI apps make you choose a mode, start a new thread, pick a
specialist, then remember where everything went. Stella keeps the top-level
experience continuous. Behind the scenes, it can split work into smaller jobs,
run several tasks side by side, keep track of what's running, and bring the result back
into the conversation. Orchestrator mode is the default, so you stay in one
conversation instead of becoming the project manager for your assistant.

## What Stella can do
- **Use your computer** — Inspect the screen, click, type, open apps, navigate windows, and work with what is actually in front of you.
- **Use the web** — Browse, search, read pages, fill forms, and use browser context when it helps.
- **Work with files** — Read, write, organize, summarize, and transform documents, spreadsheets, PDFs, presentations, images, and generated outputs.
- **Create media** — Help make images, video, audio, 3D assets, small apps, games, mockups, and visual artifacts. Image, video, music, and 3D generation come with Stella Cloud.
- **Listen and speak** — Use in-app dictation, OS-wide dictation, read-aloud, and realtime voice. Wake-word activation is optional. Dictation and wake word are on every plan; read-aloud and realtime voice come with Stella Cloud.
- **Run routines** — Create reminders, recurring check-ins, scheduled work, and automations from plain English.
- **Connect apps** — Use supported services, including the Stella mobile app, Google Workspace, and Store-backed integrations.
- **Choose your model** — Use your ChatGPT, Claude or Gemini plan, your own keys (OpenRouter included), local models, or a free option such as a Gemini key from Google.
- **Show Stella your screen** — Record your screen while you talk and draw on it, and Stella sees what you mean.
- **Sort your email** — Stella reads your Gmail, keeps what needs you with a drafted reply, and handles the rest when you say so.
- **Change Stella itself** — Ask, and Stella rewrites any part of its own app; keep the change or undo it.

## Ways to reach Stella
- **Browser** — Open Stella in your browser to chat, start tasks, and work with files. No installation needed.
- **Desktop app** — Use Stella on macOS, Windows, or Linux, with access to your computer and desktop apps.
- **Mobile app** — Chat and manage tasks from your phone. Connect the desktop app when you want Stella to work on that computer.
- **Quick access on desktop** — Capture, chat, add context, or start voice from the app or page you are already using.
- **Desktop companion** — A small Stella floating over your desktop for quick asks, dictation and voice, without opening the main window.
- **Voice and dictation** — Dictate into Stella or talk in realtime. The desktop app also supports dictation into other apps.

## Your privacy
Read our Privacy Policy for details on how Stella handles your information
and the choices available to you: ${abs("/privacy.md")}

## Use your own plan, BYOK, or local models
Stella runs on the AI you connect: your own ChatGPT, Claude (through Claude Code)
or Gemini plan, your own provider credentials, or local runtimes. Free options
include a Gemini API key from Google AI Studio, Gemini with a Google account on
the desktop app, and OpenRouter's free models. On your own plan or key, requests
go to that provider under its own policies. Provider and engine options depend on
the client you use.

Plus, Pro and Max subscribers also have Stella Provider, Stella's own models:
those requests pass through Stella's infrastructure so billing and limits can
work, responses may be buffered briefly to support stream recovery, and the model
providers that fulfill them may process and retain submitted data under their own
policies.

## Get started
Open Stella in your browser at ${abs("/chat")}, download the desktop app, or
use the mobile app.

## A running changelog
Stella ships small, frequent releases. The full log, grouped by day with each
release's highlights up top and the rest collapsed below, lives at
${abs("/learn-more/whats-new.md")}.
`;

function renderWhatsNew(): string {
  const lines: string[] = [
    header(
      "What's New",
      "/learn-more/whats-new",
      "Every Stella release, in plain English, day by day.",
    ),
  ];

  const formatItem = (item: StellaReleaseNote): string => {
    const product = noteProduct(item);
    const title = noteTitle(item);
    const text = title ? `${title}: ${noteText(item)}` : noteText(item);
    return product ? `- [${product}] ${text}` : `- ${text}`;
  };

  for (const day of releaseDays(stellaReleases)) {
    lines.push(`## ${releaseDayLabel(day)}`, "");
    for (const entry of day.releases) {
      const tags = entry.tags?.length ? ` — ${entry.tags.join(", ")}` : "";
      lines.push(`### ${entry.title ?? entry.era ?? releaseDayLabel(day)}${tags}`, "");
      if (entry.at && !entry.from) lines.push(`Published ${entry.at} (UTC)`, "");
      if (entry.highlights?.length) {
        for (const item of entry.highlights) lines.push(formatItem(item));
        lines.push("");
      }
      if (entry.more?.length) {
        lines.push(entry.highlights?.length ? "More in this release:" : "What changed:");
        for (const item of entry.more) lines.push(formatItem(item));
        lines.push("");
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderLegal(title: string, route: string, body: string): string {
  return `${header(title, route)}\n${body.trim()}\n`;
}

function faqBody(): string {
  return FAQ.map((item) => `### ${item.q}\n${item.a}`).join("\n\n");
}

function renderFaq(): string {
  return `${header(
    "Stella — frequently asked questions",
    "/#faq",
    "Direct answers about price, platforms, computer use, open source, models and tasks.",
  )}\n${faqBody()}\n`;
}

const SELF_CHANGE_MD = `Asked in Stella: “Make the send button and my message bubbles teal instead of blue.” About 80 seconds later the send button and message bubbles were teal, with Undo on the card under Stella’s report. Stella changed its own code (two interface files) while the app kept running; Undo restores it. A theme only picks from colours an app already has, a made file or app sits beside Stella, and a skill teaches it a task: here the app itself was rewritten. Recorded on Stella build d310fcbaa with Claude Opus through Claude Code.\n\nBefore: ${abs("/proof/self-change/before.jpg")} · After: ${abs("/proof/self-change/after.jpg")}`;

function compareVisualMarkdown(v: CompareVisual, them: string, sub: string): string {
  const title = "title" in v && v.title ? v.title.replace(/\.$/, "") : "";
  switch (v.kind) {
    case "where":
      return [`${sub} ${title}`, "", `Stella — ${v.stella.title}:`, ...v.stella.items.map((i) => `- ${i}`), "", `${them} — ${v.them.title}:`, ...v.them.items.map((i) => `- ${i}`)].join("\n");
    case "platforms":
      return [`${sub} ${title}`, "", `| | Stella | ${them} |`, "| --- | --- | --- |", ...v.rows.map((r) => `| ${r.name} | ${r.stella ?? "No"} | ${r.them === null ? "No" : typeof r.them === "object" ? r.them.note : r.them} |`)].join("\n");
    case "setup":
      return [`${sub} ${title}`, "", "Stella:", ...v.stella.map((s, i) => `${i + 1}. ${s}`), "", `${them}:`, ...v.them.map((s, i) => `${i + 1}. ${s}`)].join("\n");
    case "surfaces":
      return [`${sub} ${title}`, "", ...v.items.map((i) => `- **${i.name}** (${i.status}): ${i.body}`)].join("\n");
    case "cost":
      return [`${sub} ${title}`, "", ...v.bars.map((b) => `- ${b.label}: ${b.month === 0 ? "$0 extra" : `${b.month} a month, ${b.year.toLocaleString("en-US")} a year`}`), "", v.note].join("\n");
    case "plan-matrix":
      return planMatrixMarkdown(v.apps, v.title?.replace(/\.$/, "")).replace(/^## /, `${sub} `);
    case "self-change":
      return [`${sub} One real change`, "", SELF_CHANGE_MD].join("\n");
  }
}

function answerBody(page: AnswerPage, level: "##" | "#"): string {
  const sub = level === "#" ? "##" : "###";
  const lines = [page.answer, ""];
  const c = page.compare;
  if (c?.proof) {
    lines.push(`${c.proof.caption} Video: ${abs(clipPath(c.proof, "clip.mp4"))}`, "");
  }
  if (c?.visual) lines.push(compareVisualMarkdown(c.visual, c.them, sub), "");
  if (c?.run) lines.push(runResultMarkdown(c.run, sub), "");
  if (c) {
    lines.push(`${sub} Side by side`, "", `| | Stella | ${c.them} |`, "| --- | --- | --- |");
    for (const row of c.rows) lines.push(`| ${row.label} | ${row.stella} | ${row.them} |`);
    lines.push(
      "",
      `${sub} ${c.pickThem ?? `Pick the ${c.them} if`}`,
      ...c.themBetter.map((item) => `- ${item}`),
      "",
      `${sub} Pick Stella if`,
      ...c.stellaBetter.map((item) => `- ${item}`),
      "",
      `${c.proof ? `The recording is from Stella, made by FromYou LLC, the company behind Stella. We didn’t run the same task in ${c.them}; its column comes from its own pages. ` : ""}${c.checked} Sources: ${c.sources.map((source) => `[${source.label}](${source.href})`).join(", ")}.`,
      "",
    );
  }
  for (const table of page.tables ?? []) {
    lines.push(
      `${sub} ${table.title}`,
      "",
      `| | ${table.columns.join(" | ")} |`,
      `| --- |${table.columns.map(() => " --- |").join("")}`,
      ...table.rows.map((row) => `| ${row.label} | ${row.cells.join(" | ")} |`),
      "",
    );
    if (table.note) lines.push(table.note, "");
  }
  for (const pick of page.picks ?? []) {
    lines.push(`${sub} ${pick.title}`, ...pick.items.map((item) => `- ${item}`), "");
  }
  if (page.checked) {
    lines.push(`${page.checked}${page.sources?.length ? ` Sources: ${page.sources.map((source) => `[${source.label}](${source.href})`).join(", ")}.` : ""}`, "");
  }
  if (page.planMatrix && page.kind !== "compare") {    lines.push(planMatrixMarkdown().replace(/^## /, `${sub} `), "");
  }
  if (page.steps?.length) {
    lines.push(`${sub} ${(page.stepsTitle ?? "How to do it.").replace(/\.$/, "")}`, "");
    page.steps.forEach((step, i) => lines.push(`${i + 1}. **${step.title}** ${step.body}`));
    lines.push("");
  }
  if (page.points?.length) {
    lines.push(...page.points.map((point) => `- **${point.title}** — ${point.body}`), "");
  }
  if (page.demo) {
    lines.push(`${sub} An example chat`, "", `You: ${page.demo.prompt}`, "", `Stella: ${page.demo.ack}`, "", ...page.demo.rows.map((row) => `- ${row}`), "", `Stella: ${page.demo.reply}`, "");
  }
  if (page.visual === "change-card") {
    lines.push(
      `${sub} One real change`,
      "",
      "Asked in Stella: “Make the send button and my message bubbles teal instead of blue.” About 80 seconds later the send button and message bubbles were teal, with Undo on the card under Stella’s report. Stella changed its own code (two interface files) while the app kept running; Undo restores it. A theme only picks from colours an app already has, a made file or app sits beside Stella, and a skill teaches it a task: here the app itself was rewritten. Recorded on Stella build d310fcbaa with Claude Opus through Claude Code.",
      "",
      `Before: ${abs("/proof/self-change/before.jpg")} · After: ${abs("/proof/self-change/after.jpg")}`,
      "",
    );
  }
  if (page.run) {
    lines.push(runResultMarkdown(page.run, sub), "");
  }
  if (page.why?.length) {
    lines.push(`${sub} Better than a browser chat`, "", ...page.why.map((item) => `**${item.title}** ${item.body}\n`), "");
  }
  if (page.guides?.length) {
    lines.push(`${sub} Guides`, "", ...page.guides.map((id) => `- ${abs(`/how/${id}`)}`), "");
  }
  lines.push(`${sub} Questions`, "");
  for (const item of page.questions) lines.push(`**${item.q}**`, item.a, "");
  return lines.join("\n").replace(/\]\(\//g, `](${getSiteUrl().origin}/`);
}

function renderAnswerPage(page: AnswerPage): string {
  return [`## ${answerTitle(page)}`, "", `Source: ${abs(`/ai/${page.slug}`)}`, "", answerBody(page, "##")].join("\n");
}

function catalogAppBody(app: CatalogAppEntry, sub: string): string {
  const lines = [
    app.line,
    "",
    `Download: ${abs(appDownloadPath(app.id, appGuideId(app.id)))} (${platformNames(app.platforms)}). ${appOpensLine(app)}`,
    "",
    ...app.facts.map((fact) => `- **${fact.title}** ${fact.body}`),
    "",
    `${sub} Compared`,
    "",
    app.compare.line,
    ...(app.compare.sources ? ["", app.compare.sources] : []),
    "",
    `${sub} Questions`,
    "",
  ];
  for (const item of app.faq) lines.push(`**${item.q}**`, item.a, "");
  return lines.join("\n");
}

export function renderCatalogAppMarkdown(app: CatalogAppEntry): string {
  return `${header(app.metaTitle, appPath(app.id), app.metaDescription)}\n${catalogAppBody(app, "##").trimEnd()}\n`;
}

export function renderAppsIndexMarkdown(): string {
  const lines = [header(APPS_TITLE, APPS_INDEX_PATH, APPS_DESCRIPTION), ""];
  for (const app of publishedCatalogApps()) lines.push(`- [${app.name}](${abs(`${appPath(app.id)}.md`)}): ${app.line}`);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderAnswerMarkdown(page: AnswerPage): string {
  const app = liveCatalogApp(page.app);
  const get = app
    ? `Get Stella: ${abs(appDownloadPath(app.id))}. ${appOpensLine(app).replace(app.name, `[${app.name}](${abs(appPath(app.id))})`)}`
    : `Get Stella: ${abs("/download")}.`;
  return `${header(page.metaTitle, `/ai/${page.slug}`, plainText(page.metaDescription))}\n${answerBody(page, "#").trimEnd()}\n\n${get} ${PRICE_LINE}\n`;
}

export function renderAnswersIndexMarkdown(): string {
  const lines = [
    header(
      "Stella compared and explained",
      "/ai",
      "Honest comparisons of Stella (stella.sh) with the ChatGPT, Claude, Copilot and Gemini apps, and plain answers on using your ChatGPT, Claude or Gemini plan on your computer.",
    ),
  ];
  for (const group of ANSWER_GROUPS) {
    lines.push(`## ${group.title}`, "");
    for (const page of ANSWER_PAGES.filter((p) => p.kind === group.kind)) {
      lines.push(`- [${answerTitle(page)}](${abs(`/ai/${page.slug}.md`)}): ${page.metaDescription}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export type AgentPage = {
  route: string;
  mdPath: string;
  label: string;
  description: string;
  markdown: string;
};

export const AGENT_PAGES: AgentPage[] = [
  {
    route: "/",
    mdPath: "/index.md",
    label: "Home",
    description: "What Stella is and what it can do.",
    markdown: `${HOME_MD.trimEnd()}\n\n## Questions\n\n${faqBody()}\n`,
  },
  {
    route: "/#faq",
    mdPath: "/faq.md",
    label: "FAQ",
    description:
      "Direct answers: price, platforms (Mac, Windows, Linux, phone, web), computer use, open source, models and tasks.",
    markdown: renderFaq(),
  },
  {
    route: "/learn-more",
    mdPath: "/learn-more.md",
    label: "Learn More",
    description:
      "Stella in detail: capabilities, access, privacy, models, and packaging.",
    markdown: LEARN_MORE_MD,
  },
  {
    route: "/pricing",
    mdPath: "/pricing.md",
    label: "Pricing",
    description: "Plans and what every plan includes.",
    markdown: PRICING_MD,
  },
  {
    route: "/one-chat",
    mdPath: "/one-chat.md",
    label: "One chat",
    description: "One ongoing conversation: everything you ask, in one place.",
    markdown: ONE_CHAT_MD,
  },
  {
    route: "/voice",
    mdPath: "/voice.md",
    label: "Voice",
    description: "Dictation, wake word, and live voice conversation.",
    markdown: VOICE_MD,
  },
  {
    route: "/engines",
    mdPath: "/engines.md",
    label: "Stella engines",
    description:
      "Standalone C++/CUDA inference engines for open models built by the Stella team, all six public on GitHub (stella-imagesr2, stella-krea2, stella-acestep, stella-h3, stella-ming-image, stella-qwen4), with same-card benchmarks against named baselines.",
    markdown: renderEnginesMarkdown(abs),
  },
  {
    route: "/ai",
    mdPath: "/ai.md",
    label: "Stella compared and explained",
    description: "Stella vs the ChatGPT, Claude, Copilot and Gemini apps, and how to use your ChatGPT, Claude or Gemini plan on your computer.",
    markdown: renderAnswersIndexMarkdown(),
  },
  {
    route: "/learn-more/whats-new",
    mdPath: "/learn-more/whats-new.md",
    label: "What's New",
    description: "Running changelog, newest first.",
    markdown: renderWhatsNew(),
  },
  {
    route: "/privacy",
    mdPath: "/privacy.md",
    label: "Privacy Policy",
    description: "How FromYou LLC handles information.",
    markdown: renderLegal(LEGAL_TITLES.privacy, "/privacy", PRIVACY_POLICY),
  },
  {
    route: "/terms",
    mdPath: "/terms.md",
    label: "Terms of Service",
    description: "Terms governing your use of Stella.",
    markdown: renderLegal(LEGAL_TITLES.terms, "/terms", TERMS_OF_SERVICE),
  },
  {
    route: "/copyright",
    mdPath: "/copyright.md",
    label: "Copyright and DMCA Policy",
    description: "How to send FROMYOU's designated Copyright Agent a DMCA notice.",
    markdown: renderLegal("Copyright and DMCA Policy", "/copyright", COPYRIGHT_POLICY),
  },
];

const SUMMARY = [
  "> Stella is a personal AI assistant and the easiest way to use a ChatGPT, Claude or Gemini plan on",
  "> your computer: sign in with the plan, and Stella uses your computer, browses the web, works with",
  "> your files and makes images, video, music and 3D, all from one ongoing chat. It runs on Mac,",
  "> Windows, Linux (including Arch and Omarchy), iPhone, Android and the web.",
  "",
  "Key facts:",
  `- Price: ${PRICE_LINE} Stella sets no limit of its own on that use; it counts against your ChatGPT, Claude or Gemini plan. ${NO_PLAN_LINE} ${PAID_LINE} No credit card.`,
  `- Old prices: the plans on sale are Free and Stella Cloud. ${LEGACY_LINE}`,
  "- Computer use: Stella sees the screen, clicks and types in your apps on macOS, Windows and Linux (Hyprland desktops such as Omarchy), and works in your own browser through its Stella for Chrome extension.",
  "- Features: background tasks, memory and standing rules, Stella Drive across devices, tasks in the cloud, Show Stella screen recording, dictation into Stella from any app, \"Hey Stella\", live voice, a desktop companion, documents, views and apps, image, video, music and 3D, Gmail sorting with reply drafts, reminders, scheduled tasks and watches, 120+ connectors and MCP servers, and encrypted saved logins. How each one works: https://stella.sh/docs.md (a short index; fetch only the topic file you need).",
  "- Open source: MIT, [github.com/stella-sh/stella](https://github.com/stella-sh/stella). The desktop app runs from its own source code on your computer.",
  "- Your data: signed out, the desktop app keeps your conversations, memory and files on your computer, and nothing about your conversations goes to Stella's servers. Signing in is optional on desktop (needed for the phone app, sync, Messages and Stella Cloud); then conversations and task records are stored, encrypted, on Stella's servers. Stella doesn't sell your information, use conversations for ads or train AI models on them. Privacy policy: https://stella.sh/privacy.md.",
  "- Safety: Stella acts for you (files, apps, browser), so it is as powerful as the access you give it. Download it only from stella.sh, the App Store or Google Play. In Chrome it works through its own Stella Browser extension, in tabs of its own.",
  "- Tasks: hand Stella several tasks and it works on them side by side in the background, then brings the results back into the same chat.",
  "- Changes itself: other assistants that change themselves do it through plug-ins or extensions; Stella can rewrite any part of its own app, any line of its own code, just by asking. Preview it, keep it or undo it. No coding.",
  "- Models: your ChatGPT plan (Sign in with ChatGPT) or your Claude Pro, Max or Ultra plan (through Claude Code, Anthropic's own tool), or your Google AI Pro or Ultra plan for Gemini (Sign in with Google, on the desktop app), your own API keys (Anthropic, OpenAI, Google, xAI, Moonshot, Z.AI, OpenRouter, GitHub Copilot), local models, or a free option: a Gemini API key from Google AI Studio, Gemini with a Google account on the desktop app, or OpenRouter's free models. Stella doesn't include a model of its own; Plus, Pro and Max subscribers keep Stella's models while they stay subscribed.",
  "- Name: several products are called \"Stella AI\" (Stella Labs' companion app, a manifestation app, StellAssist, the Stella Atari 2600 emulator and more). This one is Stella (stella.sh), made by FromYou LLC.",
  "- Get it: https://stella.sh/download (Mac, Windows and Linux downloads), `curl -fsSL https://stella.sh/install.sh | sh` on Linux, iPhone and Android apps, or https://stella.sh/chat in a browser.",
  "- Self-hosting: Stella's server can run on your own Cloudflare account ($5/month Workers Paid plus usage, your own Claude or ChatGPT subscription for models). Agents: follow https://stella.sh/self-host.md.",
];

export function renderLlmsTxt(): string {
  const lines = ["# Stella", "", ...SUMMARY, "", "## Pages"];
  for (const page of AGENT_PAGES) {
    lines.push(`- [${page.label}](${abs(page.mdPath)}): ${page.description}`);
  }
  lines.push(
    "",
    "## Product docs",
    `- [Stella product docs](${abs("/docs.md")}): How Stella works, feature by feature. A short index; each topic is its own small file.`,
    ...PRODUCT_DOCS.map((doc) => `- [${doc.title}](${abs(`/docs/${doc.slug}.md`)}): ${doc.covers}`),
  );
  lines.push(
    "",
    "## Run your own server",
    `- [Self-host Stella](${abs("/self-host.md")}): For agents: set up a Stella server on the user's own Cloudflare account with one command, then connect the phone and desktop by QR code.`,
  );
  lines.push(
    "",
    "## Other languages",
    `The home, pricing, download, engines, voice, one-chat, learn-more and comparison pages are also translated, under /<language>/ (hreflang on every page): ${PREFIXED_LOCALES.map((locale) => `[${NATIVE_NAMES[locale]}](${abs(localizeHref(locale, "/"))})`).join(", ")}.`,
  );
  for (const group of ANSWER_GROUPS) {
    lines.push("", `## ${group.title}`);
    for (const page of ANSWER_PAGES.filter((p) => p.kind === group.kind)) {
      lines.push(`- [${answerTitle(page)}](${abs(`/ai/${page.slug}.md`)}): ${page.metaDescription}`);
    }
  }
  lines.push(
    "",
    "## How-to guides",
    `- [All how-to guides](${abs("/how.md")}): Specific problems answered properly: the manual steps, and Stella doing it on a real computer.`,
    `- [Computer chores, step by step](${abs("/learn.md")}): Exact Mac and Windows steps for converting, splitting, merging and backing up files, each with a real sample output.`,
    ...howLlmsSections(),
  );
  const apps = publishedCatalogApps();
  if (apps.length) {
    lines.push("", "## Free apps", `- [All free apps](${abs(`${APPS_INDEX_PATH}.md`)}): ${APPS_DESCRIPTION}`);
    for (const app of apps) lines.push(`- [${app.name}](${abs(`${appPath(app.id)}.md`)}): ${app.metaDescription}`);
  }
  lines.push("", "## Optional", `- [Everything in one file](${abs("/llms-full.txt")}): The pages and answers above, in full.`);
  return `${lines.join("\n")}\n`;
}

export function renderLlmsFull(): string {
  const skip = new Set(["/learn-more/whats-new.md", "/privacy.md", "/terms.md", "/copyright.md", "/faq.md", "/ai.md"]);
  const parts = ["# Stella", "", ...SUMMARY, ""];
  for (const page of AGENT_PAGES) {
    if (skip.has(page.mdPath)) continue;
    parts.push(page.markdown.trim(), "");
  }
  for (const doc of PRODUCT_DOCS) parts.push(renderProductDoc(doc).trim(), "");
  parts.push("# Stella compared and explained", "");
  for (const page of ANSWER_PAGES) parts.push(renderAnswerPage(page));
  parts.push(...howLlmsFull());
  const apps = publishedCatalogApps();
  if (apps.length) {
    parts.push("# Free apps", "");
    for (const app of apps) parts.push(`## ${app.name}`, "", `Source: ${abs(appPath(app.id))}`, "", catalogAppBody(app, "###"), "");
  }
  return `${parts.join("\n").trimEnd()}\n`;
}
