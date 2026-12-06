import { steadyNow } from "@stella/contracts/server-clock";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createExecutionContextSnapshot,
  type ExecutionContextSnapshot,
  type ExecutionDestination,
  type MediaAccess,
} from "@stella/contracts/execution-context";
import { STELLA_PROMPTS_PATH } from "@stella/contracts/stella-api";
import type { UserPresence } from "@stella/contracts/backend/presence";
import type { AccountStanding } from "@stella/contracts/account-standing";
import { BackendClient } from "@stella/contracts/backend/client";
import { readOrSeedPersonality } from "@stella/runtime/kernel/personality/personality";
import { resolveRuntimeSourceAsset } from "@stella/runtime/kernel/shared/runtime-paths";
import { renderSkillCatalogBlock } from "@stella/runtime/kernel/shared/skill-catalog";
import type { StellaAgentPromptId, StellaContextSources, StellaMemory } from "../stella/context.ts";

const BUNDLED_PROMPTS = (() => {
  const fromRelative = fileURLToPath(new URL("../../../runtime/extensions/stella-runtime/", import.meta.url));
  if (existsSync(fromRelative)) return fromRelative;
  return resolveRuntimeSourceAsset("extensions", "stella-runtime");
})();

const bundledPath = (id: StellaAgentPromptId): string =>
  path.join(BUNDLED_PROMPTS, "agent-metadata", id.replace(/^agents\//, ""));

const OPTIONAL_FILE_CACHE_MAX = 64;
const optionalFileCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number; text: string | undefined }
>();

const readOptional = async (file: string): Promise<string | undefined> => {
  try {
    const s = await stat(file);
    const cached = optionalFileCache.get(file);
    if (
      cached &&
      cached.mtimeMs === s.mtimeMs &&
      cached.ctimeMs === s.ctimeMs &&
      cached.size === s.size &&
      cached.ino === s.ino
    ) {
      return cached.text;
    }
    const raw = await readFile(file, "utf8");
    const text = raw.trim() === "" ? undefined : raw;
    optionalFileCache.delete(file);
    optionalFileCache.set(file, {
      mtimeMs: s.mtimeMs,
      ctimeMs: s.ctimeMs,
      size: s.size,
      ino: s.ino,
      text,
    });
    while (optionalFileCache.size > OPTIONAL_FILE_CACHE_MAX) {
      const oldest = optionalFileCache.keys().next().value;
      if (oldest === undefined) break;
      optionalFileCache.delete(oldest);
    }
    return text;
  } catch {
    optionalFileCache.delete(file);
    return undefined;
  }
};

type ServedPrompts = { revision: string; prompts: Map<string, string>; checkedAt: number };

const SERVED_PROMPTS_MAX_AGE_MS = 5 * 60_000;

function servedPrompts(backendUrl: string | undefined) {
  let current: ServedPrompts | undefined;
  let pending: Promise<void> | undefined;
  const refresh = async () => {
    if (!backendUrl) return;
    try {
      const response = await fetch(`${backendUrl.replace(/\/+$/, "")}${STELLA_PROMPTS_PATH}`, {
        headers: current ? { "if-none-match": `"${current.revision}"` } : {},
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 304 && current) {
        current = { ...current, checkedAt: steadyNow() };
        return;
      }
      if (!response.ok) return;
      const body = (await response.json()) as { revision: string; prompts: { id: string; content: string }[] };
      current = {
        revision: body.revision,
        prompts: new Map(body.prompts.map((prompt) => [prompt.id, prompt.content])),
        checkedAt: steadyNow(),
      };
    } catch {}
  };
  const start = () => (pending ??= refresh().finally(() => (pending = undefined)));
  return async (id: string): Promise<string | undefined> => {
    if (current === undefined) await start();
    else if (steadyNow() - current.checkedAt > SERVED_PROMPTS_MAX_AGE_MS) void start();
    return current?.prompts.get(id);
  };
}

const PRESENCE_FIRST_READ_MS = 1_500;

let presenceWatch: { key: string; client: BackendClient; latest?: UserPresence | null; first: Promise<void> } | undefined;

export function desktopPresenceSource(
  auth: () => { baseUrl: string; authToken: string } | null,
  account?: () => string | null,
): () => Promise<UserPresence | null | undefined> {
  return async () => {
    const current = auth();
    const owner = account ? account() : "";
    if (!current || owner === null) {
      presenceWatch?.client.dispose();
      presenceWatch = undefined;
      return undefined;
    }
    const key = `${current.baseUrl}\n${owner}`;
    if (presenceWatch?.key !== key) {
      presenceWatch?.client.dispose();
      const client = new BackendClient({ baseUrl: current.baseUrl, getToken: async () => auth()?.authToken ?? null });
      let settle: () => void = () => {};
      const entry: NonNullable<typeof presenceWatch> = { key, client, first: new Promise((resolve) => (settle = resolve)) };
      client.watch(
        "presence.get",
        {},
        (value) => {
          entry.latest = value;
          settle();
        },
        () => settle(),
      );
      presenceWatch = entry;
    }
    const watch = presenceWatch;
    if (watch.latest === undefined) await Promise.race([watch.first, new Promise((resolve) => setTimeout(resolve, PRESENCE_FIRST_READ_MS))]);
    return presenceWatch === watch ? watch.latest : undefined;
  };
}

export type DesktopSourcesOptions = {
  stellaHome: string;
  backendUrl?: string;
  memoryEnabled?: () => boolean;
  destination: ExecutionDestination;
  media?: () => MediaAccess | undefined;
  locale?: () => Promise<string | undefined>;
  cloudStored?: boolean;
  executionContext?: () => Promise<ExecutionContextSnapshot | undefined>;
  placement?: () => Promise<string | undefined>;
  signedIn?: () => boolean;
  standing?: () => Promise<AccountStanding | undefined>;
};

export function desktopContextSources(options: DesktopSourcesOptions): StellaContextSources {
  const served = servedPrompts(options.backendUrl);
  return {
    env: "desktop",
    homeFolders: { home: os.homedir(), stellaHome: path.resolve(options.stellaHome) },
    agentPrompt: async (id) => (await served(id)) ?? (await readOptional(bundledPath(id))),
    personality: async () => readOrSeedPersonality(options.stellaHome) || undefined,
    memory: async (): Promise<StellaMemory> => {
      if (options.memoryEnabled?.() === false) return { enabled: false };
      const [main, rules] = await Promise.all([
        readOptional(path.join(options.stellaHome, "memories", "main.md")),
        readOptional(path.join(options.stellaHome, "memories", "rules.md")),
      ]);
      return { enabled: true, ...(main ? { main } : {}), ...(rules ? { rules } : {}) };
    },
    rules: async () =>
      options.memoryEnabled?.() === false
        ? undefined
        : await readOptional(path.join(options.stellaHome, "memories", "rules.md")),
    skillsCatalog: async () => renderSkillCatalogBlock(options.stellaHome),
    ...(options.placement ? { placement: options.placement } : {}),
    executionContext: async () => {
      const loaded = await options.executionContext?.();
      return createExecutionContextSnapshot({
        devices: loaded?.devicesKnown ? loaded.devices : null,
        destination: options.destination,
        media: loaded?.media ?? options.media?.(),
        emotes: loaded?.emotes,
        alwaysOn: loaded?.alwaysOn,
      });
    },
    locale: async () => options.locale?.(),
    ...(options.signedIn
      ? {
          account: async () => {
            if (!options.signedIn!()) return { signedIn: false };
            const standing = await options.standing?.().catch(() => undefined);
            return standing ? { signedIn: true, standing } : { signedIn: true };
          },
        }
      : {}),
    codeHistory: async (agentType) => agentType !== "orchestrator" || options.cloudStored === true,
  };
}
