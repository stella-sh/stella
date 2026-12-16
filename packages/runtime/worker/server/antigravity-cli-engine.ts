import { mkdir } from "node:fs/promises";
import { cliSessionStore } from "./cli-session-store.js";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  ClaudeCodeEngine,
  ClaudeCodeSessionRef,
  ClaudeCodeToolOutcome,
  ClaudeCodeTransport,
} from "@stella/agent/engine/claude-code";
import { resolveAgentWorkingDirectory } from "../../kernel/agent-runtime/shared.js";
import {
  antigravityCliProblem,
  createAntigravityCliRuntime,
  type AntigravityCliConfig,
} from "../../kernel/integrations/antigravity-cli-acp.js";
import { antigravityCliKeeper } from "../../kernel/integrations/antigravity-cli-install.js";
import { antigravityHomeFor } from "../../kernel/integrations/antigravity-cli-status.js";
import { stellaAgentShellEnvironment } from "../../kernel/tools/stella-agent-env.js";
import { TOOL_RESULT_AUTHORIZED_IMAGES, type AuthorizedToolImage, type ToolResult } from "../../kernel/tools/types.js";
import type { OpenSession } from "./sessions.js";

const IMAGE_TYPES = new Set<AuthorizedToolImage["mimeType"]>(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const toToolResult = (outcome: ClaudeCodeToolOutcome): ToolResult => {
  const text = outcome.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
  const images: AuthorizedToolImage[] = outcome.content
    .filter((part): part is ImageContent => part.type === "image")
    .filter((image) => IMAGE_TYPES.has(image.mimeType as AuthorizedToolImage["mimeType"]))
    .map((image) => ({
      data: Buffer.from(image.data, "base64"),
      mimeType: image.mimeType as AuthorizedToolImage["mimeType"],
      sourcePath: "stella-tool-result",
    }));
  return {
    ...(outcome.isError ? { error: text || "The tool failed." } : { result: text }),
    ...(images.length > 0 ? { [TOOL_RESULT_AUTHORIZED_IMAGES]: images } : {}),
  };
};

export const antigravityCliConfigFor = (session: OpenSession): AntigravityCliConfig => ({
  launch: (signal) => antigravityCliKeeper.select({ repair: "wait", signal }),
  home: () => antigravityHomeFor(session.config.get().stellaDataDirPath),
});

const transportFor = (session: OpenSession, runtime: ReturnType<typeof createAntigravityCliRuntime>): ClaudeCodeTransport => {
  const dataDir = () => session.config.get().stellaDataDirPath;
  const appDir = session.key.stellaAppDir;
  const cwdOf = (ref: ClaudeCodeSessionRef) =>
    resolveAgentWorkingDirectory({
      agentType: ref.role === "orchestrator" ? "orchestrator" : "general",
      stellaAppDir: appDir,
      stellaDataDir: dataDir(),
      ...(ref.cwd ? { workingDirectory: ref.cwd } : {}),
    }) ?? process.cwd();
  const shellEnv = (ref: ClaudeCodeSessionRef, cwd: string): Record<string, string> =>
    session.runnerCell.get()?.piTools.shellEnvironment({
      conversationId: ref.conversationId,
      ...(ref.threadId ? { agentId: ref.threadId } : {}),
      cwd,
    }) ??
    stellaAgentShellEnvironment({
      stellaAppDir: appDir,
      stellaDataDir: dataDir(),
      ...(ref.threadId ? { agentId: ref.threadId } : {}),
    });
  return {
    forks: true,
    prepareFork: (ref, sessionId) => runtime.fork(ref.sessionKey, sessionId),
    resume: async (ref, { held }) => {
      const live = runtime.liveSessionId(ref.sessionKey);
      return live ? { sessionId: live } : held ? { sessionId: held } : {};
    },
    runTurn: async (spec) => {
      const ref = spec.session;
      const cwd = cwdOf(ref);
      await mkdir(cwd, { recursive: true }).catch(() => undefined);
      return await runtime.runTurn({
        ref: { sessionKey: ref.sessionKey, role: ref.role },
        cwd,
        env: { ...(process.env as Record<string, string>), ...shellEnv(ref, cwd) },
        ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
        ...(spec.fork ? { fork: true as const } : {}),
        model: spec.model,
        thinkingLevel: spec.thinkingLevel,
        systemPrompt: spec.systemPrompt,
        prompt: spec.prompt,
        images: spec.images,
        resumeFallbackPrompt: spec.resumeFallbackPrompt,
        resumeFallbackImages: spec.resumeFallbackImages,
        tools: spec.tools,
        nativeTools: spec.nativeTools,
        signal: spec.signal,
        executeTool: async (toolCallId, name, args, signal) => toToolResult(await spec.executeTool(toolCallId, name, args, signal)),
        onEvent: (event) => spec.onEvent(event),
        onNativeToolEnd: ({ toolCallId, result, isError }) => spec.onNativeToolEnd({ toolUseId: toolCallId, result, isError }),
        onSessionId: (sessionId) => spec.onSessionId(sessionId),
        onControl: ({ inject }) => spec.control({ inject, endStep: () => false }),
        onModelFallback: (text) => spec.onStatus({ state: "model-fallback", text }),
        ...(ref.role === "orchestrator" && !ref.ephemeral && !spec.backgroundWake && !spec.quiet ? { offerModelSwitch: true } : {}),
        onUsageLimit: (status) => spec.onStatus(status),
      });
    },
    close: (ref) => runtime.close(ref.sessionKey),
    release: (ref) => runtime.release(ref.sessionKey),
    wakeUsageLimitHolds: (sessionKeys, choice) => runtime.wakeUsageLimitHolds((sessionKey) => sessionKeys.has(sessionKey), choice),
  };
};

const engines = new WeakMap<OpenSession, Promise<ClaudeCodeEngine>>();

export const antigravityCliEngineFor = (session: OpenSession): Promise<ClaudeCodeEngine> => {
  let engine = engines.get(session);
  if (!engine) {
    const runtime = createAntigravityCliRuntime(antigravityCliConfigFor(session));
    engine = import("@stella/agent/engine/claude-code").then(({ createClaudeCodeEngine, ANTIGRAVITY_CLI_FLAVOR }) =>
      createClaudeCodeEngine({
        flavor: ANTIGRAVITY_CLI_FLAVOR,
        transport: transportFor(session, runtime),
        sessions: cliSessionStore(session.config.get().stellaDataDirPath, "antigravity-cli"),
        report: (error) => console.error("[antigravity-cli-engine]", error),
      }),
    );
    engines.set(session, engine);
  }
  return engine;
};

export const antigravityCliProblemFor = (session: OpenSession): Promise<string | undefined> => antigravityCliProblem(antigravityCliConfigFor(session));
