import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { ImageContent, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createAntigravityCliRuntime } from "../integrations/antigravity-cli-acp.js";
import { antigravityCliKeeper } from "../integrations/antigravity-cli-install.js";
import { antigravityHomeFor } from "../integrations/antigravity-cli-status.js";

const ANTIGRAVITY_PROVIDER = "antigravity";
const NO_TOOLS =
  "Answer from what this message gives you. Use no tools: don't read files, search or run commands.";

/** The Gemini model a one-shot asks for when the person's assistant runs on Gemini (`antigravity/<id>`), else undefined. */
export const antigravityOneShotModel = (
  modelName: string | undefined,
): string | undefined => {
  const value = modelName?.trim() ?? "";
  const slash = value.indexOf("/");
  if (slash <= 0 || value.slice(0, slash) !== ANTIGRAVITY_PROVIDER)
    return undefined;
  return value.slice(slash + 1) || "default";
};

const runtimes = new Map<
  string,
  ReturnType<typeof createAntigravityCliRuntime>
>();

const runtimeFor = (stellaDataDir: string) => {
  let runtime = runtimes.get(stellaDataDir);
  if (!runtime) {
    runtime = createAntigravityCliRuntime({
      launch: (signal) =>
        antigravityCliKeeper.select({ repair: "wait", signal }),
      home: () => antigravityHomeFor(stellaDataDir),
    });
    runtimes.set(stellaDataDir, runtime);
  }
  return runtime;
};

/**
 * One answer from the person's Gemini (the Antigravity CLI Stella signed them in to), for background calls that run on
 * their assistant's model: a Gemini model isn't reachable by API key, only through the CLI. Each call is its own CLI
 * session in an empty folder, closed when it answers.
 */
const UNCANCELLED_LIMIT_MS = 5 * 60_000;

export const runAntigravityOneShot = async (args: {
  stellaDataDir: string;
  model: string;
  systemPrompt?: string;
  userText: string;
  images?: readonly ImageContent[];
  reasoningEffort?: string;
  signal?: AbortSignal;
}): Promise<string> => {
  const runtime = runtimeFor(args.stellaDataDir);
  const sessionKey = `one-shot-${randomUUID()}`;
  const cwd = path.join(args.stellaDataDir, "state", "one-shot");
  await mkdir(cwd, { recursive: true }).catch(() => undefined);
  // A caller that can't cancel still gets an end: a CLI turn that never answers would otherwise hold its session open.
  const signal = args.signal ?? AbortSignal.timeout(UNCANCELLED_LIMIT_MS);
  const systemPrompt = args.systemPrompt?.trim()
    ? `${args.systemPrompt.trim()}\n\n${NO_TOOLS}`
    : NO_TOOLS;
  const thinkingLevel = (
    args.reasoningEffort && args.reasoningEffort !== "none"
      ? args.reasoningEffort
      : "low"
  ) as ModelThinkingLevel;
  try {
    const { text } = await runtime.runTurn({
      ref: { sessionKey, role: "worker" },
      cwd,
      env: process.env as Record<string, string>,
      model: args.model,
      thinkingLevel,
      systemPrompt,
      prompt: args.userText,
      images: [...(args.images ?? [])],
      resumeFallbackPrompt: args.userText,
      tools: [],
      nativeTools: [],
      signal,
      executeTool: async () => ({ error: "No tools in this call." }),
      onEvent: () => undefined,
      onNativeToolEnd: () => undefined,
      onSessionId: () => undefined,
      onControl: () => undefined,
      onModelFallback: () => undefined,
    });
    return text.trim();
  } finally {
    runtime.close(sessionKey);
  }
};
