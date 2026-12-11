/**
 * "Have Claude / ChatGPT / Gemini set up Stella for you": right after someone connects their own AI on a computer,
 * that AI takes a quick look at what's on the computer (a short digest the app gathers in a moment: AI chats and
 * projects, installed apps, folder names) and comes back with a setup about them: a few lines for Stella's memory,
 * Apps worth building, a look, a change to Stella and, only if they pick it, a voice.
 */

export type PersonalSetupEngine = "claude" | "chatgpt" | "gemini";

export const PERSONAL_SETUP_ENGINE_LABEL: Record<PersonalSetupEngine, string> =
  {
    claude: "Claude",
    chatgpt: "ChatGPT",
    gemini: "Gemini",
  };

/** What the look around this computer found, for the card's progress line. */
export type PersonalSetupFound = {
  /** AI chats and AI notes found (Claude Code, Codex, Antigravity, Cursor). */
  aiChats: number;
  /** Project folders (in ~/projects, ~/code, …). */
  projects: number;
  /** Installed apps worth naming, most telling first. */
  apps: string[];
  /** The digest is worth asking about (not an empty computer). */
  anything: boolean;
  ms: number;
};

export type PersonalSetupApp = {
  title: string;
  /** One line on why it's for them. */
  why: string;
  /** What Stella is asked to build. */
  prompt: string;
  /** A ready-made App in Stella's catalog that already does this. */
  catalogId?: string;
};

export type PersonalSetupChange = { title: string; prompt: string };
export type PersonalSetupLook = { lookId: string; why: string };
export type PersonalSetupVoice = { label: string; text: string };
export type PersonalSetupArea = {
  slug: string;
  description: string;
  body: string;
};

export type PersonalSetupSuggestions = {
  about: string[];
  prefs: string[];
  areas: PersonalSetupArea[];
  apps: PersonalSetupApp[];
  look: PersonalSetupLook | null;
  change: PersonalSetupChange | null;
  voice: PersonalSetupVoice | null;
};

export type PersonalSetupResult = PersonalSetupSuggestions & {
  /** The lines saved to Stella's memory (main.md), in order; empty when memory already held something. */
  saved: string[];
  /** How long the AI took, and the whole pass. */
  modelMs: number;
  totalMs: number;
};

export type PersonalSetupStatus = {
  /** Stella's memory is still empty on this computer and the setup hasn't run here. */
  eligible: boolean;
  /** This computer has AI chats or notes the setup can read. */
  aiHistory: boolean;
};

export type PersonalSetupDeckItem = {
  id: string;
  kind: "app" | "change";
  title: string;
  prompt: string;
  catalogId?: string;
};

const clip = (value: unknown, max: number): string =>
  typeof value === "string"
    ? value.replace(/\s+/gu, " ").trim().slice(0, max)
    : "";

const lines = (value: unknown, count: number, max: number): string[] =>
  Array.isArray(value)
    ? value
        .map((entry) => clip(entry, max))
        .filter(Boolean)
        .slice(0, count)
    : [];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MIN_AREA_DESCRIPTION = 24;

/** Reads the AI's answer: the first JSON object in it, every field checked and trimmed; anything off is dropped. */
export const parsePersonalSetupSuggestions = (
  text: string,
  known: { lookIds: readonly string[]; catalogIds: readonly string[] },
): PersonalSetupSuggestions | null => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const record = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;

  const apps: PersonalSetupApp[] = (Array.isArray(raw.apps) ? raw.apps : [])
    .map(record)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => {
      const catalogId = clip(entry.catalogId, 80);
      return {
        title: clip(entry.title, 48),
        why: clip(entry.why, 160),
        prompt: clip(entry.prompt, 1200),
        ...(catalogId && known.catalogIds.includes(catalogId)
          ? { catalogId }
          : {}),
      };
    })
    .filter((app) => app.title && app.prompt)
    .slice(0, 3);

  const lookRaw = record(raw.look);
  const lookId = clip(lookRaw?.lookId, 40);
  const look =
    lookRaw && known.lookIds.includes(lookId)
      ? { lookId, why: clip(lookRaw.why, 160) }
      : null;

  const changeRaw = record(raw.change);
  const change =
    changeRaw && clip(changeRaw.title, 60) && clip(changeRaw.prompt, 1200)
      ? {
          title: clip(changeRaw.title, 60),
          prompt: clip(changeRaw.prompt, 1200),
        }
      : null;

  const voiceRaw = record(raw.voice);
  const voice =
    voiceRaw && clip(voiceRaw.label, 32) && clip(voiceRaw.text, 400)
      ? { label: clip(voiceRaw.label, 32), text: clip(voiceRaw.text, 400) }
      : null;

  const areas: PersonalSetupArea[] = (Array.isArray(raw.areas) ? raw.areas : [])
    .map(record)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      slug: clip(entry.slug, 48).toLowerCase(),
      description: clip(entry.description, 160),
      body:
        typeof entry.body === "string" ? entry.body.trim().slice(0, 2_000) : "",
    }))
    .filter(
      (area) =>
        SLUG.test(area.slug) &&
        area.slug !== "main" &&
        area.description.length >= MIN_AREA_DESCRIPTION &&
        area.body,
    )
    .slice(0, 2);

  return {
    about: lines(raw.about, 5, 200),
    prefs: lines(raw.prefs, 3, 200),
    areas,
    apps,
    look,
    change,
    voice,
  };
};

/** The suggestions that wait as starter chips above an empty chat until used. */
export const personalSetupDeck = (
  suggestions: Pick<PersonalSetupSuggestions, "apps" | "change">,
): PersonalSetupDeckItem[] => [
  ...suggestions.apps.map((app, index) => ({
    id: `app-${index}`,
    kind: "app" as const,
    title: app.title,
    prompt: app.prompt,
    ...(app.catalogId ? { catalogId: app.catalogId } : {}),
  })),
  ...(suggestions.change
    ? [
        {
          id: "change",
          kind: "change" as const,
          title: suggestions.change.title,
          prompt: suggestions.change.prompt,
        },
      ]
    : []),
];

export const personalSetupSystemPrompt = (input: {
  engine: PersonalSetupEngine;
  language: string;
  lookIds: readonly string[];
  catalog: readonly { id: string; title: string }[];
}): string =>
  [
    `You are ${PERSONAL_SETUP_ENGINE_LABEL[input.engine]}, setting up Stella for the person who just connected you to it. Stella is a desktop AI assistant that runs on your plan: it chats, works on their computer, and builds Apps (small tools with their own window, made from one request, which can read local files through a helper).`,
    "You get a short digest of what's on their computer: their AI chats and notes, project folders, installed apps and folder names. Work out who they are and what they do, and answer with ONE JSON object, nothing before or after it:",
    `{"about": [...], "prefs": [...], "areas": [...], "apps": [...], "look": {...} | null, "change": {...} | null, "voice": {...} | null}`,
    "- about: 2 to 5 short lines Stella keeps in memory about them, telegraphic, each a fact the digest shows (what they work on, the tools they use, what they make or play). No guesses about age, gender, health, money or relationships; no names of other people; no file paths.",
    "- prefs: 0 to 3 lines on how they want things done, only when their own AI instructions say so in words (e.g. 'Wants direct answers, no filler'). Otherwise [].",
    '- areas: 0 to 2 of their biggest ongoing projects or interests, each {"slug": kebab-case topic name, "description": what the file holds (at least 24 characters), "body": a short Markdown brief of what the digest shows about it}.',
    '- apps: 0 to 3 Apps worth building for exactly what they do, strongest first, each {"title": 2-5 words, "why": one short line saying what it does for them, "prompt": the request to Stella that builds it, naming the real folders, files or programs it works with}. Concrete and useful every day beats clever; one great App beats three fillers. If one of these ready-made Apps fits exactly, add "catalogId" with its id: ' +
      input.catalog.map((app) => `${app.id} (${app.title})`).join(", ") +
      ".",
    `- look: the built-in look that suits them best, {"lookId": one of ${input.lookIds.join(", ")}, "why": a few words}, or null.`,
    '- change: one change to Stella itself that would fit how they work (a panel, a button, a layout or a feature in Stella\'s own interface), {"title": 2-6 words, "prompt": the request to Stella to change its own interface that way}, or null.',
    '- voice: only if the digest clearly shows how they talk, a way for Stella to talk to them, {"label": 1-3 words, "text": one or two lines of instruction to Stella}; else null. Never a persona or a gimmick.',
    `Write every text for the person in ${input.language}, plain and friendly, in everyday words, no jargon. Use only what the digest shows. Answer from the digest alone: use no tools.`,
  ].join("\n");
