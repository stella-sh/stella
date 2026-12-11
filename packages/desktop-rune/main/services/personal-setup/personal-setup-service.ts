// "Have Claude / ChatGPT / Gemini set up Stella for you" (contracts/personal-setup.ts): the look around this computer,
// the one call to the person's own AI, and the few files it may write: Stella's memory (main.md and up to two area
// files) right away while memory is still empty, and PERSONALITY.md only when the person picks a voice.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parsePersonalSetupSuggestions,
  personalSetupSystemPrompt,
  type PersonalSetupEngine,
  type PersonalSetupFound,
  type PersonalSetupResult,
  type PersonalSetupStatus,
} from "@stella/contracts/personal-setup";
import { CATALOG_APPS } from "@stella/contracts/catalog-apps";
import {
  memoryFileSha,
  writeMemoryFileCas,
} from "@stella/node-shared/memory/memory-file-cas.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
  PERSONALITY_FILE,
} from "@stella/node-shared/memory/memory-layout.js";
import { MEMORY_LAYOUT_MARKER } from "@stella/node-shared/memory/memory-layout-2.js";
import { redactMemoryText } from "@stella/node-shared/memory/redaction.js";
import {
  collectPersonalSetupDigest,
  hasLocalAiHistory,
  type PersonalSetupDigest,
} from "./digest.js";

type OneShotRunner = {
  runOneShotCompletion(request: {
    agentType: string;
    systemPrompt?: string;
    userText: string;
    maxOutputTokens?: number;
    model?: string;
    reasoningEffort?: "none" | "low";
    requestId?: string;
  }): Promise<{ text: string }>;
  cancelOneShotCompletion?(request: { requestId: string }): Promise<unknown>;
};

const STATE_FILE = "personal-setup.json";
const WHO_HEADING = "## Who the user is";
const PREFS_HEADING = "## How the user wants things done";
const AREAS_HEADING = "## Areas";
const MODEL_TIMEOUT_MS = 120_000;
/**
 * Gemini's most capable model takes 17-18 s over this digest at low thinking; its fast model with the least thinking
 * answers inside the 6-12 s the card is built for, and the setup is suggestions, not deep work. Claude and ChatGPT keep
 * the person's own model at low effort.
 */
const GEMINI_SETUP_MODEL = "antigravity/gemini-4-hydrogen";
const setupModel = (
  engine: PersonalSetupEngine,
): { model?: string; reasoningEffort: "none" | "low" } =>
  engine === "gemini"
    ? { model: GEMINI_SETUP_MODEL, reasoningEffort: "none" }
    : { reasoningEffort: "low" };

type Written = {
  /** main.md as it was before (null: there was none) and as the setup wrote it. */
  mainBefore: string | null;
  mainWritten: string;
  areas: { file: string; written: string }[];
  personality: { before: string | null; written: string } | null;
};

const encode = (text: string) => new TextEncoder().encode(text);
const shaOf = (text: string | null) =>
  text === null ? null : memoryFileSha(encode(text));

const readOrNull = async (file: string): Promise<string | null> => {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
};

/** Memory holds nothing of the person yet: no file, or only the layout marker, headings and blank lines. */
export const memoryIsEmpty = (main: string | null): boolean =>
  main === null ||
  main
    .split("\n")
    .map((line) => line.trim())
    .every(
      (line) => !line || line.startsWith("#") || /^<!--.*-->$/u.test(line),
    );

const bullet = (line: string) =>
  `- ${redactMemoryText(line)
    .replace(/^[-*]\s+/u, "")
    .trim()}`;

const renderMain = (
  about: string[],
  prefs: string[],
  areas: { slug: string; description: string }[],
): string =>
  [
    MEMORY_LAYOUT_MARKER,
    WHO_HEADING,
    ...about.map(bullet),
    ...(prefs.length ? ["", PREFS_HEADING, ...prefs.map(bullet)] : []),
    ...(areas.length
      ? [
          "",
          AREAS_HEADING,
          ...areas.map((area) => `- ${area.slug}.md: ${area.description}`),
        ]
      : []),
    "",
  ].join("\n");

export class PersonalSetupService {
  private digest: PersonalSetupDigest | null = null;
  private written: Written | null = null;
  private running: string | null = null;

  constructor(
    private readonly options: {
      getStellaDataDir: () => string | null;
      getRunner: () => OneShotRunner | null;
      home?: string;
    },
  ) {}

  private home() {
    return this.options.home ?? os.homedir();
  }

  private dataDir(): string {
    const dir = this.options.getStellaDataDir();
    if (!dir) throw new Error("Stella isn't ready yet. Try again in a moment.");
    return dir;
  }

  private mainFile() {
    return path.join(this.dataDir(), MAIN_MEMORY_RELATIVE_PATH);
  }

  private async ranHere(): Promise<boolean> {
    return (
      (await readOrNull(path.join(this.dataDir(), "state", STATE_FILE))) !==
      null
    );
  }

  async status(): Promise<PersonalSetupStatus> {
    const empty = memoryIsEmpty(await readOrNull(this.mainFile()));
    return {
      eligible: empty && !(await this.ranHere()),
      aiHistory: hasLocalAiHistory(this.home()),
    };
  }

  /** The look around this computer (well under a second), kept for `suggest`. */
  async look(): Promise<PersonalSetupFound> {
    this.digest = await collectPersonalSetupDigest(this.home());
    return this.digest.found;
  }

  private inflight: Promise<PersonalSetupResult> | null = null;
  private last: PersonalSetupResult | null = null;

  /**
   * The pass runs here, not in the window: the person keeps chatting while it works, and a window that reloads meanwhile
   * picks the answer up with resume().
   */
  run(input: {
    engine: PersonalSetupEngine;
    language: string;
    lookIds: string[];
  }): Promise<PersonalSetupResult> {
    if (this.inflight) return this.inflight;
    const pass = this.suggest(input).then((result) => {
      this.last = result;
      return result;
    });
    this.inflight = pass;
    void pass.then(
      () => (this.inflight = null),
      () => (this.inflight = null),
    );
    return pass;
  }

  /** The pass still running, or the one that finished since Stella started; null when there is neither. */
  resume(): Promise<PersonalSetupResult> | PersonalSetupResult | null {
    return this.inflight ?? this.last;
  }

  /** Asks the person's AI, saves what it says about them to memory while memory is still empty, and returns it all. */
  private async suggest(input: {
    engine: PersonalSetupEngine;
    language: string;
    lookIds: string[];
  }): Promise<PersonalSetupResult> {
    const started = performance.now();
    const runner = this.options.getRunner();
    if (!runner)
      throw new Error("Stella isn't ready yet. Try again in a moment.");
    const digest =
      this.digest ?? (await collectPersonalSetupDigest(this.home()));
    const requestId = `personal-setup-${crypto.randomUUID()}`;
    this.running = requestId;
    const systemPrompt = personalSetupSystemPrompt({
      engine: input.engine,
      language: input.language || "English",
      lookIds: input.lookIds,
      catalog: CATALOG_APPS.map((app) => ({ id: app.id, title: app.title })),
    });
    const modelStarted = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let text: string;
    try {
      ({ text } = await Promise.race([
        runner.runOneShotCompletion({
          agentType: "general",
          systemPrompt,
          userText: `What's on this computer:\n\n${digest.text || "(Nothing found: a new computer.)"}`,
          maxOutputTokens: 3_000,
          ...setupModel(input.engine),
          requestId,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("The AI didn't answer in time.")),
            MODEL_TIMEOUT_MS,
          );
        }),
      ]));
    } finally {
      if (timer) clearTimeout(timer);
      if (this.running === requestId) this.running = null;
    }
    const modelMs = Math.round(performance.now() - modelStarted);
    const suggestions = parsePersonalSetupSuggestions(text, {
      lookIds: input.lookIds,
      catalogIds: CATALOG_APPS.map((app) => app.id),
    });
    if (!suggestions) throw new Error("The AI's answer couldn't be read.");
    const dataDir = this.dataDir();
    await fs.mkdir(path.join(dataDir, "state"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "state", STATE_FILE),
      JSON.stringify({ at: Date.now(), engine: input.engine, modelMs }),
    );
    const saved = await this.saveMemory(
      suggestions.about,
      suggestions.prefs,
      suggestions.areas,
    );
    return {
      ...suggestions,
      saved,
      modelMs,
      totalMs: Math.round(performance.now() - started),
    };
  }

  async cancel(): Promise<void> {
    const requestId = this.running;
    this.running = null;
    if (requestId)
      await this.options
        .getRunner()
        ?.cancelOneShotCompletion?.({ requestId })
        .catch(() => undefined);
  }

  private async saveMemory(
    about: string[],
    prefs: string[],
    areas: { slug: string; description: string; body: string }[],
  ): Promise<string[]> {
    if (!about.length && !prefs.length) return [];
    const file = this.mainFile();
    const before = await readOrNull(file);
    if (!memoryIsEmpty(before)) return [];
    const dataDir = this.dataDir();
    const keptAreas: {
      slug: string;
      description: string;
      file: string;
      written: string;
    }[] = [];
    for (const area of areas) {
      const areaFile = path.join(
        dataDir,
        MEMORIES_DIR,
        "areas",
        `${area.slug}.md`,
      );
      if ((await readOrNull(areaFile)) !== null) continue;
      const written = `${redactMemoryText(area.body).trim()}\n`;
      const outcome = await writeMemoryFileCas(
        areaFile,
        encode(written),
        null,
        null,
      );
      if (outcome.status === "moved") continue;
      keptAreas.push({ ...area, file: areaFile, written });
    }
    const mainWritten = renderMain(about, prefs, keptAreas);
    const outcome = await writeMemoryFileCas(
      file,
      encode(mainWritten),
      shaOf(before),
      null,
    );
    if (outcome.status === "moved") {
      for (const area of keptAreas)
        await this.removeIfUnchanged(area.file, area.written);
      return [];
    }
    this.written = {
      mainBefore: before,
      mainWritten,
      areas: keptAreas.map(({ file: f, written }) => ({ file: f, written })),
      personality: this.written?.personality ?? null,
    };
    return [...about, ...prefs].map((line) => bullet(line).slice(2));
  }

  private async removeIfUnchanged(
    file: string,
    written: string,
  ): Promise<void> {
    if ((await readOrNull(file)) === written)
      await fs.rm(file, { force: true });
  }

  /** Takes one saved line back out of memory. */
  async removeLine(input: { line: string }): Promise<string[]> {
    const file = this.mainFile();
    const current = await readOrNull(file);
    if (current === null) return [];
    const target = `- ${String(input?.line ?? "").trim()}`;
    const next = current
      .split("\n")
      .filter((line) => line.trim() !== target)
      .join("\n");
    if (next !== current) {
      const outcome = await writeMemoryFileCas(
        file,
        encode(next),
        shaOf(current),
        null,
      );
      if (outcome.status !== "moved" && this.written?.mainWritten === current)
        this.written = { ...this.written, mainWritten: next };
    }
    return this.savedLines(next);
  }

  private savedLines(main: string): string[] {
    return main
      .split("\n")
      .filter(
        (line) => line.startsWith("- ") && !/^- [a-z0-9-]+\.md: /u.test(line),
      )
      .map((line) => line.slice(2));
  }

  /** Puts memory back as it was before the setup (only what the setup wrote and nobody changed since). */
  async undo(): Promise<void> {
    const written = this.written;
    if (!written) return;
    const file = this.mainFile();
    const current = await readOrNull(file);
    if (current === written.mainWritten) {
      if (written.mainBefore === null) await fs.rm(file, { force: true });
      else
        await writeMemoryFileCas(
          file,
          encode(written.mainBefore),
          shaOf(current),
          null,
        );
    }
    for (const area of written.areas)
      await this.removeIfUnchanged(area.file, area.written);
    this.written = {
      ...written,
      areas: [],
      mainWritten: written.mainBefore ?? "",
    };
  }

  /** The voice the person picked (null: back to Stella's own). Never called without their pick. */
  async setVoice(input: { text: string | null }): Promise<void> {
    const file = path.join(this.dataDir(), PERSONALITY_FILE);
    const current = await readOrNull(file);
    const text = typeof input?.text === "string" ? input.text.trim() : "";
    const mine = this.written?.personality ?? null;
    if (!text) {
      if (mine && current === mine.written) {
        if (mine.before === null) await fs.rm(file, { force: true });
        else
          await writeMemoryFileCas(
            file,
            encode(mine.before),
            shaOf(current),
            null,
          );
      }
      if (this.written) this.written = { ...this.written, personality: null };
      return;
    }
    const written = `${redactMemoryText(text)}\n`;
    const outcome = await writeMemoryFileCas(
      file,
      encode(written),
      shaOf(current),
      null,
    );
    if (outcome.status === "moved")
      throw new Error("Stella's voice changed meanwhile.");
    const before = mine && current === mine.written ? mine.before : current;
    this.written = {
      ...(this.written ?? { mainBefore: null, mainWritten: "", areas: [] }),
      personality: { before, written },
    };
  }
}
