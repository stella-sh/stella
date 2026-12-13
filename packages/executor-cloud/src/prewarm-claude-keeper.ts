import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import type { AgentModelReasoningEffort } from "@stella/contracts/agent-engine";
import { CLOUD_CLAUDE_ACCOUNTS_ROOT, isCloudClaudeAccountKey } from "@stella/contracts/cloud-native-state";
import { CLOUD_TOOL_HOME, toolStateEnvironment } from "@stella/contracts/cloud-tool-home";
import { buildClaudeCodeNativeToolRuntimePrompt } from "@stella/runtime/kernel/integrations/claude-code-session-runtime.js";
import { createClaudeCodeToolMcpHost } from "@stella/runtime/kernel/integrations/claude-code-tool-mcp-host.js";
import { resolveExternalCliPath } from "@stella/node-shared/integrations/external-cli-resolution.js";
import { prepareCloudClaudeCli } from "./claude-cli.js";
import {
  claudeKeeperPrewarmMarkerPath,
  openClaudeKeeper,
} from "./claude-keeper-client.js";
import {
  prepareClaudeSandbox,
  probeClaudeSandbox,
  restoreNativeStateOwner,
  sandboxedClaudeLaunch,
} from "./claude-sandbox.js";
import { cloudCatalogToolHost, resolveCloudAgentToolCatalog, withCodePrompt } from "./cloud-agent-tools-catalog.js";
import {
  CLOUD_HOST_STATE,
  CLOUD_TOOL_PROCESS_IDENTITY,
} from "./cloud-process-isolation.js";
import { prepareCloudToolFilesystem } from "./cloud-tool-workspace.js";
import {
  buildGeneralAgentPrompt,
  type GeneralAgentPromptSkills,
} from "./general-agent-prompt.js";
import {
  buildClaudeChildEnv,
  buildCloudClaudeTakeoverArgs,
  cloudClaudeAccountDirectory,
  cloudClaudeRoleProfile,
  cloudNativeStateRootForThread,
  deterministicUuid,
  foldersIdentity,
  markChangedKeeperKeyParts,
  stateFilesIdentity,
  stringEnv,
  type ClaudeKeeperPrewarmMarker,
} from "./native-agent-turn.js";
import {
  SANDBOX_FINGERPRINTS_ENV,
  SANDBOX_FINGERPRINTS_FILE,
} from "./secure-value-fingerprints.js";
import {
  toolStateDir,
  WORLD_ROOT,
} from "./workspace-paths.js";
import { ensureWorldBaseIndex } from "./world-sync.js";

export type WarmSpareClaudeConfig = {
  threadId: string;
  conversationId?: string;
  accountKey: string;
  model: string;
  fastMode?: boolean;
  reasoningEffort: AgentModelReasoningEffort;
  systemPrompt: string;
  skills?: GeneralAgentPromptSkills;
};

export type WarmSpareInput = {
  worldIndex?: boolean;
  claude?: WarmSpareClaudeConfig;
};

export type WarmSpareResult = {
  ok: true;
  worldIndexReady: boolean;
  toolFsReady: boolean;
  keeperWarmed: boolean;
  accountEmptyVerified?: boolean;
  reason?: string;
  elapsedMs: number;
};

const PREWARM_MCP_READY_TIMEOUT_MS = 15_000;

const warmClaudeKeeper = async (
  config: WarmSpareClaudeConfig,
): Promise<{ warmed: boolean; reason?: string }> => {
  if (process.platform !== "linux") {
    return { warmed: false, reason: "unsupported_platform" };
  }
  if (!config.threadId.trim() || !isCloudClaudeAccountKey(config.accountKey)) {
    return { warmed: false, reason: "invalid_config" };
  }
  await prepareCloudClaudeCli();

  const toolHost = cloudCatalogToolHost(config.conversationId ?? "prewarm");
  let claudeToolMcpHost:
    | Awaited<ReturnType<typeof createClaudeCodeToolMcpHost>>
    | undefined;
  let keeper: Awaited<ReturnType<typeof openClaudeKeeper>>;
  let released = false;
  const stateRoot = cloudNativeStateRootForThread(config.threadId);
  try {
    const { claudeToolSet, cloudToolMetadata, codePrompt } = resolveCloudAgentToolCatalog(toolHost);
    claudeToolMcpHost = await createClaudeCodeToolMcpHost({
      tools: cloudToolMetadata,
      identityScope: `prewarm:${config.threadId}`,
      allowLegacyImagePathReopen: false,
      getActiveTurn: () => undefined,
    });

    const profile = cloudClaudeRoleProfile({
      role: "agent",
      threadId: config.threadId,
      conversationId: config.conversationId ?? "prewarm",
      nativeTools: claudeToolSet.nativeTools,
    });
    const cloudSystemPrompt = buildGeneralAgentPrompt(config.systemPrompt, {
      threadId: config.threadId,
      ...(config.skills ? { skills: config.skills } : {}),
    });
    const fullSystemPrompt = buildClaudeCodeNativeToolRuntimePrompt(
      withCodePrompt(cloudSystemPrompt, codePrompt),
      claudeToolSet.nativeTools,
    );
    const sessionId = deterministicUuid(profile.sessionKey);
    const hookScript = fileURLToPath(
      new URL("./claude-post-tool-use-hook.ts", import.meta.url),
    );
    const postToolUseHookCommand = `"${process.execPath}" "${hookScript}"`;
    const args = buildCloudClaudeTakeoverArgs({
      model: config.model,
      fastMode: config.fastMode === true,
      reasoningEffort: config.reasoningEffort,
      systemPrompt: fullSystemPrompt,
      stellaToolNames: claudeToolMcpHost.claudeToolNames,
      resume: false,
      sessionId,
      includePartialMessages: profile.includePartialMessages,
      nativeTools: profile.nativeTools,
      postToolUseHookCommand,
    });

    // Always start from a brand-new, empty, private account directory/inode (NO credentials)
    // and a fresh empty session state root so a snapshot-restored spare can never expose
    // prior credentials before turn-authorized login sync.
    const accountDirectory = cloudClaudeAccountDirectory({
      key: config.accountKey,
      email: "",
    });
    await mkdir(CLOUD_CLAUDE_ACCOUNTS_ROOT, { recursive: true, mode: 0o700 });
    await chmod(CLOUD_CLAUDE_ACCOUNTS_ROOT, 0o700);
    await rm(accountDirectory, { recursive: true, force: true });
    await mkdir(accountDirectory, { mode: 0o700 });
    await chmod(accountDirectory, 0o700);
    if ((await readdir(accountDirectory)).length > 0) {
      return { warmed: false, reason: "account_dir_not_empty" };
    }

    await rm(stateRoot, { recursive: true, force: true });
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await chmod(stateRoot, 0o700);

    const sandboxHome = WORLD_ROOT;
    const baseEnv = buildClaudeChildEnv({
      initialEnv: process.env,
      stateRoot,
      accountDirectory,
      reasoningEffort: config.reasoningEffort,
      ...(profile.mcpToolTimeoutMs !== undefined
        ? { mcpToolTimeoutMs: profile.mcpToolTimeoutMs }
        : {}),
      ...(profile.autoCompactWindowTokens !== undefined
        ? { autoCompactWindowTokens: profile.autoCompactWindowTokens }
        : {}),
    });
    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...toolStateEnvironment(CLOUD_TOOL_HOME),
      HOME: sandboxHome,
      USER: CLOUD_TOOL_PROCESS_IDENTITY.user,
      LOGNAME: CLOUD_TOOL_PROCESS_IDENTITY.user,
      TMPDIR: "/tmp",
      [SANDBOX_FINGERPRINTS_ENV]: SANDBOX_FINGERPRINTS_FILE,
    };
    const env = stringEnv(childEnv);
    const claudeCommand = resolveExternalCliPath("claude");

    const sandbox = await prepareClaudeSandbox({
      stateRoot,
      accountDirectory,
      cwd: profile.cwd,
      home: sandboxHome,
      threadKey: profile.sessionKey,
      fresh: true,
    });
    const escaped = await probeClaudeSandbox(sandbox, {
      hookScript,
      runtime: process.execPath,
      requireCredentials: false,
    });
    if (escaped) {
      await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
      return { warmed: false, reason: `probe_failed:${escaped.slice(0, 120)}` };
    }

    keeper = await openClaudeKeeper(config.threadId);
    if (!keeper) {
      await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
      return { warmed: false, reason: "keeper_unavailable" };
    }

    const keyParts = {
      threadId: config.threadId,
      command: realpathSync(claudeCommand),
      account: config.accountKey,
      toolCatalogHash: claudeToolMcpHost.toolCatalogHash,
      args,
      env,
      cwd: profile.cwd,
    };
    const keeperKey = createHash("sha256")
      .update(JSON.stringify(keyParts))
      .digest("hex");
    await markChangedKeeperKeyParts(config.threadId, keyParts);

    const launch = sandboxedClaudeLaunch(sandbox, claudeCommand, args);
    await keeper.attach({
      t: "attach",
      key: keeperKey,
      reusable: false,
      state: null,
      spawn: {
        ...launch,
        env,
        cwd: profile.cwd,
      },
    });

    const toolChannel = claudeToolMcpHost.openControlChannel(
      (line) => keeper?.write(`${line}\n`),
      {
        listed: false,
        onPreToolUse: () => undefined,
      },
    );
    keeper.onLine((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          toolChannel.handle(parsed as Record<string, unknown>);
        }
      } catch {}
    });
    keeper.write(`${toolChannel.initializeLine}\n`);

    const readyOutcome = await Effect.runPromise(
      Effect.raceFirst(
        Effect.tryPromise({
          try: async () => {
            await claudeToolMcpHost!.waitForClientReady(
              undefined,
              PREWARM_MCP_READY_TIMEOUT_MS,
            );
            return "ready" as const;
          },
          catch: (error) => error,
        }),
        Effect.raceFirst(
          Effect.tryPromise({
            try: async () => {
              await keeper!.exited;
              return "exited" as const;
            },
            catch: (error) => error,
          }),
          Effect.sleep(PREWARM_MCP_READY_TIMEOUT_MS).pipe(
            Effect.as("timeout" as const),
          ),
        ),
      ).pipe(Effect.catch(() => Effect.succeed("failed" as const))),
    );
    toolChannel.close();
    if (readyOutcome !== "ready" || !toolChannel.listed()) {
      await keeper.kill().catch(() => undefined);
      await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
      return { warmed: false, reason: `handshake_${readyOutcome}` };
    }

    if ((await readdir(accountDirectory)).length > 0) {
      await keeper.kill().catch(() => undefined);
      await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
      return { warmed: false, reason: "account_dir_populated_during_prewarm" };
    }
    await keeper.park(stateRoot);
    await restoreNativeStateOwner(stateRoot);
    const [files, folders] = await Promise.all([
      stateFilesIdentity(stateRoot),
      foldersIdentity(accountDirectory, stateRoot),
    ]);
    await keeper.release({
      mac: "",
      credentials: "",
      files,
      folders,
      prewarmed: true,
    });
    await writeFile(
      claudeKeeperPrewarmMarkerPath(config.threadId),
      JSON.stringify({
        threadId: config.threadId,
        files,
        folders,
        createdAt: Date.now(),
      } satisfies ClaudeKeeperPrewarmMarker),
      { mode: 0o600 },
    );
    released = true;
    keeper.close();
    return { warmed: true };
  } catch (error) {
    if (keeper && !released) {
      await keeper.kill().catch(() => undefined);
      keeper.close();
    }
    if (!released) {
      await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    return {
      warmed: false,
      reason: error instanceof Error ? error.message.slice(0, 160) : String(error),
    };
  } finally {
    await claudeToolMcpHost?.close().catch(() => undefined);
    await toolHost.shutdown().catch(() => undefined);
  }
};

export const runWarmSpareCli = async (argv: readonly string[]): Promise<void> => {
  const started = performance.now();
  const flagIndex = argv.indexOf("--warm-spare");
  const inputPath = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  let input: WarmSpareInput = {};
  if (inputPath) {
    const raw = await readFile(inputPath, "utf8");
    await rm(inputPath, { force: true }).catch(() => undefined);
    input = JSON.parse(raw) as WarmSpareInput;
  }

  const workspaceRoot = WORLD_ROOT;
  const workspaceStateDir = toolStateDir(workspaceRoot);

  let toolFsReady = false;
  let worldIndexReady = false;
  await Promise.all([
    prepareCloudToolFilesystem({
      workspaceRoot,
      workspaceStateDir,
      toolHome: CLOUD_TOOL_HOME,
    })
      .then(() => {
        toolFsReady = true;
      })
      .catch(() => undefined),
    input.worldIndex
      ? ensureWorldBaseIndex(workspaceRoot)
          .then(() => {
            worldIndexReady = true;
          })
          .catch(() => undefined)
      : Promise.resolve(),
  ]);

  let keeperWarmed = false;
  let accountEmptyVerified = false;
  let reason: string | undefined;
  if (input.claude) {
    const outcome = await warmClaudeKeeper(input.claude);
    keeperWarmed = outcome.warmed;
    accountEmptyVerified = outcome.warmed;
    reason = outcome.reason;
  }

  const result: WarmSpareResult = {
    ok: true,
    worldIndexReady,
    toolFsReady,
    keeperWarmed,
    ...(accountEmptyVerified ? { accountEmptyVerified: true } : {}),
    ...(reason ? { reason } : {}),
    elapsedMs: Math.round(performance.now() - started),
  };
  const serialized = `${JSON.stringify(result)}\n`;
  const stdoutFlushed = Effect.callback<void>((resume) => {
    process.stdout.write(serialized, () => resume(Effect.void));
  });
  await Effect.runPromise(Effect.raceFirst(stdoutFlushed, Effect.sleep(1_000)));
};
