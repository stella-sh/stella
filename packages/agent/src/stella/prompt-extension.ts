import type { Context } from "@earendil-works/chord/context";
import { defineExtension, section, type HookRegistration, type PromptInput, type PromptSection } from "@earendil-works/pi-durable";
import {
  renderExecutionDestination,
  renderExecutionDevices,
  renderEmailAccess,
  renderAlwaysOn,
  renderEmotesAccess,
  renderMediaAccess,
} from "@stella/contracts/execution-context";
import { agentIdentityText } from "@stella/contracts/agent-messaging";
import { renderStellaPrompt, stellaPromptTools } from "@stella/contracts/stella-prompts";
import { RESULTS_PROMPT_GUIDANCE } from "@stella/contracts/result-cards";
import { workerCodeMode } from "@stella/contracts/worker-code-mode";
import {
  MAIN_MEMORY_DISPLAY_PATH,
  MAIN_MEMORY_INJECTED_MAX_CHARS,
} from "@stella/node-shared/memory/memory-layout";
import { shapeResidentMemoryDoc } from "@stella/node-shared/memory/resident-doc-shape";
import { responseLanguageSection } from "@stella/runtime/kernel/runner/locale-prompt";
import { StellaAgentDoc, type StellaAgentRole } from "./agent-doc.ts";
import { messageIdsHook } from "./message-ids.ts";
import { firstAnswersHook } from "./first-answers.ts";
import { inlineViewGuardHook } from "./inline-view-guard.ts";
import { processableImagesHook } from "./processable-images.ts";
import {
  BUILT_IN_MODEL_SECTION,
  BUILT_IN_MODEL_TEXT,
  ENGINE_MODEL_SECTION,
  engineModelText,
  isBuiltInStellaModel,
  residentContextHook,
  runsOn,
} from "./resident-context.ts";
import type { ExecutionContextSnapshot } from "@stella/contracts/execution-context";
import { accountStandingLines } from "@stella/contracts/account-standing";
import type { StellaAgentPromptId, StellaContextSources, StellaMemory } from "./context.ts";
import { WORKER_PROMPT, WORKER_PROMPT_TOOLS } from "./worker-prompt.ts";
import { rulesDoc, standingRulesSection, startupDoc } from "./standing-rules.ts";

export const STELLA_PROMPT_EXTENSION = "stella-prompt";

export const promptBody = (source: string): string => {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(source);
  return (match ? source.slice(match[0].length) : source).trim();
};

const memoryDoc = (path: string, raw: string | undefined, maxChars: number): string | undefined =>
  startupDoc(path, raw === undefined ? undefined : shapeResidentMemoryDoc(raw, maxChars));

/** Placed as a resident change at the first turn after an erase, so it sits between the earlier messages and the new ones. */
export const memoryErasedNote = (erasedAt: number): string =>
  `Memory was erased at ${new Date(erasedAt).toISOString().slice(0, 16).replace("T", " ")} UTC: what it held before is gone. Conversations from before then stay; save something said in them only if the user asks for that thing.`;

type RenderPassCache = {
  role?: Promise<StellaAgentRole>;
  memory?: Promise<StellaMemory>;
  executionContext?: Promise<ExecutionContextSnapshot | undefined>;
};

const renderPassCaches = new WeakMap<PromptInput, RenderPassCache>();

const passCacheFor = (input: PromptInput): RenderPassCache => {
  let cache = renderPassCaches.get(input);
  if (!cache) {
    cache = {};
    renderPassCaches.set(input, cache);
  }
  return cache;
};

const role = (input: PromptInput, context: Context): Promise<StellaAgentRole> =>
  (passCacheFor(input).role ??= input.read
    .snapshot(StellaAgentDoc, input.conversationId, context)
    .then((snapshot) => snapshot ?? { agentType: "orchestrator", depth: 0 }));

const promptIdFor = (agent: StellaAgentRole): StellaAgentPromptId =>
  agent.agentType === "orchestrator" ? "agents/orchestrator.md" : "agents/general.md";

const AGENTS_MD_MAX_CHARS = 32_000;

type HomeFolders = { readonly home: string; readonly stellaHome: string };

const trimSeparators = (dir: string): string => dir.replace(/[\\/]+$/u, "");

const stellaHomeUnderHome = (folders: HomeFolders): boolean => {
  const home = trimSeparators(folders.home);
  const stellaHome = trimSeparators(folders.stellaHome);
  return stellaHome === `${home}/.stella` || stellaHome === `${home}\\.stella`;
};

const stellaHomePaths = (folders: HomeFolders | undefined): ((text: string) => string) => {
  if (!folders || stellaHomeUnderHome(folders)) return (text) => text;
  const stellaHome = trimSeparators(folders.stellaHome);
  return (text) => (text.includes(".stella") ? text.replace(/~[\\/]\.stella(?![\w.-])/gu, () => stellaHome) : text);
};

const homeFoldersLine = (folders: HomeFolders): string =>
  stellaHomeUnderHome(folders)
    ? `Your home folder \`~\` is ${folders.home} and \`~/.stella/\` is ${folders.stellaHome}; expand \`~\` from these when a path must be absolute, never from other paths you see.`
    : `Your home folder \`~\` is ${folders.home}. Stella's own folder is ${trimSeparators(folders.stellaHome)}, outside \`~\`: use its full path, never \`~/.stella\`.`;

const workingDirectory = async (
  input: PromptInput,
  context: Context,
  homeFolders: StellaContextSources["homeFolders"],
): Promise<string | undefined> => {
  const lines: string[] = [];
  const cwd = input.agent.cwd;
  const env = input.env;
  if (cwd && env && (await role(input, context)).agentType !== "orchestrator") {
    lines.push(
      `Your working directory is ${cwd}: shell commands and relative paths start there. You can still read and change files anywhere the work needs.`,
    );
    const file = await env.joinPath([env.cwd, "AGENTS.md"], context);
    const text = file.ok ? await env.readTextFile(file.value, context) : undefined;
    if (file.ok && text?.ok && text.value.trim()) {
      const body = text.value.trim();
      const shown =
        body.length > AGENTS_MD_MAX_CHARS
          ? `${body.slice(0, AGENTS_MD_MAX_CHARS)}\n\n[Truncated: read ${file.value} for the rest.]`
          : body;
      lines.push(`The project's instructions for agents, from ${file.value}:`, startupDoc(file.value, shown)!);
    }
  }
  if (homeFolders) lines.splice(Math.min(lines.length, 1), 0, homeFoldersLine(homeFolders));
  return lines.length > 0 ? lines.join("\n\n") : undefined;
};

const agentIdentity: PromptSection["render"] = async (input, context) => {
  const agent = await role(input, context);
  if (agent.agentType === "orchestrator" || !agent.threadId) return undefined;
  return agentIdentityText({
    threadId: agent.threadId,
    ...(agent.startedBy
      ? {
          startedBy: {
            threadId: agent.startedBy.threadId,
            label: agent.startedBy.label,
            ...(agent.startedBy.label === "Stella" ? { stella: true } : {}),
          },
        }
      : {}),
  });
};

const ACCOUNT_TEXT = {
  signedIn:
    "The user is signed in to their Stella account: conversations, memory, views, Drive and settings sync across their devices, and schedules run in the cloud while their computers are off.",
  signedOut: [
    "The user hasn't signed in to a Stella account, so everything stays on this computer: no sync, phone, web chat, Stella Drive or other devices, and schedules and tasks run only while Stella runs here.",
    "Don't describe or promise any of those as theirs. When one is what they want, say a free sign-in adds it (Sign in, top right).",
  ].join("\n"),
};

const orchestratorOnly = (
  render: (input: PromptInput, context: Context) => Promise<string | undefined>,
): PromptSection["render"] =>
  async (input, context) => ((await role(input, context)).agentType === "orchestrator" ? render(input, context) : undefined);

type PreambleCacheEntry = {
  source: string;
  env: StellaContextSources["env"];
  toolsKey: string;
  rendered: string;
};

const PREAMBLE_CACHE_MAX = 16;

export function stellaPromptExtension(sources: StellaContextSources, imageBudgetHook?: HookRegistration) {
  const memory = (input: PromptInput, context: Context) =>
    (passCacheFor(input).memory ??= sources.memory(context));
  const executionContext = (input: PromptInput, context: Context) =>
    (passCacheFor(input).executionContext ??= sources.executionContext(input.conversationId, context));
  const preambleCache: PreambleCacheEntry[] = [];
  const renderPreambleCached = (
    source: string,
    toolNames: readonly string[],
    historyOn: boolean,
    memoryOn: boolean,
    agentGpu = false,
  ): string => {
    const toolsKey = `${agentGpu ? 1 : 0}:${historyOn ? 1 : 0}:${memoryOn ? 1 : 0}:${toolNames.join("\0")}`;
    for (let i = preambleCache.length - 1; i >= 0; i -= 1) {
      const entry = preambleCache[i]!;
      if (entry.source === source && entry.env === sources.env && entry.toolsKey === toolsKey) {
        if (i !== preambleCache.length - 1) {
          preambleCache.splice(i, 1);
          preambleCache.push(entry);
        }
        return entry.rendered;
      }
    }
    const tools = stellaPromptTools(toolNames, { history: historyOn, memory: memoryOn });
    const rendered = renderStellaPrompt(promptBody(source), { env: sources.env, tools, agentGpu });
    preambleCache.push({ source, env: sources.env, toolsKey, rendered });
    if (preambleCache.length > PREAMBLE_CACHE_MAX) preambleCache.shift();
    return rendered;
  };
  const localPaths = stellaHomePaths(sources.env === "cloud" ? undefined : sources.homeFolders);
  const sections: PromptSection[] = [
    section(
      "preamble",
      async (input, context) => {
        const agent = await role(input, context);
        if (workerCodeMode(agent.agentType)) {
          const historyOn = (await sources.codeHistory?.(agent.agentType, context)) ?? false;
          const memoryOn = sources.env !== "cloud" && (await memory(input, context)).enabled;
          const contract = renderPreambleCached(WORKER_PROMPT, WORKER_PROMPT_TOOLS, historyOn, memoryOn);
          const guidance = (await sources.workerGuidance?.(context))?.trim();
          return guidance ? `${contract}\n\n${guidance}` : contract;
        }
        const source = await sources.agentPrompt(promptIdFor(agent), context);
        if (source === undefined) return undefined;
        const memoryOn = agent.agentType === "orchestrator" && (await memory(input, context)).enabled;
        const toolNames = input.agent.tools.map((tool) => tool.name);
        const hasCode = toolNames.includes("code");
        const historyOn = hasCode && ((await sources.codeHistory?.(agent.agentType, context)) ?? false);
        const agentGpu = agent.agentType === "orchestrator" && toolNames.includes("spawn_agent") &&
          (await executionContext(input, context))?.agentGpu === true;
        return renderPreambleCached(source, toolNames, historyOn, memoryOn && hasCode, agentGpu);
      },
      { tag: false },
    ),
    section(
      "personality",
      orchestratorOnly(async (_input, context) => startupDoc("~/.stella/PERSONALITY.md", await sources.personality(context))),
      { tag: false },
    ),
    section(
      "main-memory",
      orchestratorOnly(async (input, context) => {
        const docs = await memory(input, context);
        if (!docs.enabled) return undefined;
        const doc = memoryDoc(MAIN_MEMORY_DISPLAY_PATH, docs.main, MAIN_MEMORY_INJECTED_MAX_CHARS);
        if (docs.erasedAt === undefined) return doc;
        return [doc, memoryErasedNote(docs.erasedAt)].filter(Boolean).join("\n");
      }),
      { tag: false },
    ),
    section(
      "standing-rules",
      async (input, context) => {
        if ((await role(input, context)).agentType !== "orchestrator") return standingRulesSection(await sources.taskMemory?.(context));
        const docs = await memory(input, context);
        return docs.enabled ? rulesDoc(docs.rules) : undefined;
      },
      { tag: false },
    ),
    section("skills", async (_input, context) => sources.skillsCatalog(context), { tag: false }),
    section("execution-devices", async (input, context) => {
      const orchestrator = (await role(input, context)).agentType === "orchestrator";
      if (!orchestrator && !input.agent.tools.some((tool) => tool.name === "switch_to" || tool.name === "switch_destination")) return undefined;
      const snapshot = await executionContext(input, context);
      return snapshot && renderExecutionDevices(snapshot, orchestrator ? "orchestrator" : "agent");
    }),
    section("execution-destination", async (input, context) => {
      const snapshot = await executionContext(input, context);
      if (!snapshot) return undefined;
      if ((await role(input, context)).agentType !== "orchestrator") return renderExecutionDestination(snapshot);
      const placement = snapshot.placement ?? (await sources.placement?.(context).catch(() => undefined));
      return renderExecutionDestination(placement ? { ...snapshot, placement } : snapshot, "orchestrator");
    }),
    section("account", async (input, context) => {
      const account = await sources.account?.(context);
      if (!account) return undefined;
      if (!account.signedIn) return ACCOUNT_TEXT.signedOut;
      if (!account.standing || (await role(input, context)).agentType !== "orchestrator") return ACCOUNT_TEXT.signedIn;
      return [ACCOUNT_TEXT.signedIn, ...accountStandingLines(account.standing)].join("\n");
    }),
    section(ENGINE_MODEL_SECTION, async (input) =>
      input.agent.model ? engineModelText(runsOn(input.agent.model.provider, input.agent.model.modelId, input.agent.thinkingLevel)) : undefined,
    ),
    section(
      BUILT_IN_MODEL_SECTION,
      orchestratorOnly(async (input) =>
        input.agent.model &&
        isBuiltInStellaModel(input.agent.model.provider, input.agent.model.modelId) &&
        input.agent.tools.some((tool) => tool.name === "connect_plan")
          ? BUILT_IN_MODEL_TEXT
          : undefined,
      ),
    ),
    section("working-directory", async (input, context) =>
      sources.env === "cloud" ? undefined : workingDirectory(input, context, sources.homeFolders),
    ),
    section("agent-identity", agentIdentity),
    section("media-access", async (input, context) => {
      const snapshot = await executionContext(input, context);
      return snapshot && renderMediaAccess(snapshot);
    }),
    section(
      "email",
      orchestratorOnly(async (input, context) => {
        const snapshot = await executionContext(input, context);
        return snapshot && renderEmailAccess(snapshot);
      }),
    ),
    section(
      "emotes",
      orchestratorOnly(async (input, context) => {
        const snapshot = await executionContext(input, context);
        return snapshot && renderEmotesAccess(snapshot);
      }),
    ),
    section(
      "always-on",
      orchestratorOnly(async (input, context) => {
        const snapshot = await executionContext(input, context);
        return snapshot && renderAlwaysOn(snapshot);
      }),
    ),
    section("result-cards", orchestratorOnly(async () => RESULTS_PROMPT_GUIDANCE), { tag: false }),
    section(
      "response-language",
      orchestratorOnly(async (_input, context) => responseLanguageSection(await sources.locale?.(context))?.text),
      { tag: false },
    ),
  ];
  return defineExtension({
    name: STELLA_PROMPT_EXTENSION,
    hooks: [processableImagesHook, ...(imageBudgetHook ? [imageBudgetHook] : []), residentContextHook, firstAnswersHook, inlineViewGuardHook, messageIdsHook],
    sections: sections.map((s) => ({
      ...s,
      render: async (input: PromptInput, context: Context) => {
        const text = await s.render(input, context);
        return text === undefined ? undefined : localPaths(text);
      },
    })),
  });
}
