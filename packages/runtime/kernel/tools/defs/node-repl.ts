import type {
  NodeReplKernelRegistry,
  NodeReplCellObservation,
  NodeReplKernelManagerOptions,
} from "../../computer-use/kernel.js";
import { splitViewReviews } from "@stella/contracts/code-nested-tools";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { workerCodeMode } from "@stella/contracts/worker-code-mode";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_BROWSER_VALUES,
  type ToolDefinition,
} from "../types.js";
import { CODE_TOOL_NAME } from "../code-tool.js";
import { browserApiHint } from "../../browser-use/api-hints.js";
import {
  CODE_MAX_WAIT_MS,
  CODE_TOOL_DESCRIPTION,
  CODE_TOOL_PARAMETERS,
  CODE_TOOL_REPLAY,
} from "./code-def.js";

export type CodeToolOptions = NodeReplKernelManagerOptions & {
  registry?: NodeReplKernelRegistry;
  getRegistry?: () => Promise<NodeReplKernelRegistry>;
};

const FAILED_OUTPUT_MAX_CHARS = 1_900;

const cleanCodeError = (raw: string): string => {
  const lines = raw.split("\n");
  const position = raw.match(/stella-code:(\d+):(\d+)/);
  const kept = lines.filter((line) => !/^\s+at\s/.test(line));
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  const message = kept.join("\n").trim() || "Code cell failed.";
  const located =
    position && !message.includes(`stella-code:${position[1]}`)
      ? `${message} (line ${position[1]}:${position[2]})`
      : message;
  const hint = browserApiHint(message);
  return hint ? `${located}\nHint: ${hint}` : located;
};

export const createCodeTool = (options: CodeToolOptions): ToolDefinition => {
  let fallbackRegistryPromise: Promise<NodeReplKernelRegistry> | null = null;
  const resolveRegistry = async (): Promise<NodeReplKernelRegistry> => {
    if (options.registry) return options.registry;
    if (options.getRegistry) return await options.getRegistry();
    fallbackRegistryPromise ??= import("../../computer-use/kernel.js").then(
      ({ NodeReplKernelRegistry }) => new NodeReplKernelRegistry(options),
    );
    return await fallbackRegistryPromise;
  };
  const observationDetails = (observation: NodeReplCellObservation) => {
    const { shownCalls } = splitViewReviews(observation.shownCalls);
    const media = observation.content?.filter((item) => item.type !== "text");
    return {
      ...(media && media.length > 0 ? { code: { content: media } } : {}),
      ...(observation.mapArtifacts?.length === 1
        ? { map: observation.mapArtifacts[0] }
        : {}),
      ...(observation.mapArtifacts && observation.mapArtifacts.length > 1
        ? { maps: [...observation.mapArtifacts] }
        : {}),
      ...(shownCalls.length ? { shownCalls } : {}),
    };
  };
  const withDetails = <T extends Record<string, unknown>>(
    result: T,
    observation: NodeReplCellObservation,
  ) => {
    const details = observationDetails(observation);
    const withDetail = Object.keys(details).length > 0 ? { ...result, details } : result;
    const values = observation.browserText?.valuesIn(
      String(result.error ?? result.result ?? ""),
    );
    return Object.assign(withDetail, {
      ...(observation.pictures?.length
        ? { [TOOL_RESULT_AUTHORIZED_IMAGES]: [...observation.pictures] }
        : {}),
      ...(values?.length ? { [TOOL_RESULT_BROWSER_VALUES]: values } : {}),
    });
  };
  const modelText = (observation: NodeReplCellObservation): string =>
    (observation.content ?? [])
      .flatMap((item) => {
        if (item.type === "text") return [item.text];
        if (item.type === "audio") {
          return [
            `[Audio output available at ${item.path}${item.mimeType ? ` (${item.mimeType})` : ""}.]`,
          ];
        }
        return [];
      })
      .join("\n");
  const seconds = (elapsedMs: number) =>
    `${(elapsedMs / 1000).toFixed(elapsedMs < 10_000 ? 1 : 0)}s`;
  const resetNote = (observation: NodeReplCellObservation) =>
    observation.reset && observation.reset.reason !== "explicit"
      ? "[runtime reset]"
      : "";
  const join = (...parts: string[]) => parts.filter(Boolean).join("\n");
  const resultForObservation = (
    observation: NodeReplCellObservation,
    stopRequested: boolean,
    codeMode: boolean,
  ) => {
    const text = splitViewReviews(observation.shownCalls).withReviews(modelText(observation));
    if (observation.status === "running") {
      return withDetails(
        {
          result: join(
            text,
            codeMode
              ? `[Cell ${observation.cellId} is still running after ${seconds(observation.elapsedMs)} and now runs in the background. You will be notified with its output when it finishes. Do not poll for it, wait on it or rerun it. Keep working on anything that does not depend on it (a new code call runs at once); if you have nothing else to do, end your response and you will be resumed when it finishes.]`
              : `[running · cell_id=${observation.cellId} · ${seconds(observation.elapsedMs)}]`,
          ),
        },
        observation,
      );
    }
    if (observation.status === "failed") {
      if (stopRequested && observation.reset?.reason === "terminated") {
        return withDetails(
          { result: join(text, "[stopped · runtime reset]") },
          observation,
        );
      }
      const failure = join(
        cleanCodeError(observation.error ?? "Code cell failed."),
        resetNote(observation),
      );
      const budget = FAILED_OUTPUT_MAX_CHARS - failure.length;
      const partial =
        text.length <= budget
          ? text
          : budget > 40
            ? `[earlier output omitted]\n${text.slice(text.length - budget + 26).replace(/^\n/, "")}`
            : "";
      return withDetails({ error: join(partial, failure) }, observation);
    }
    return withDetails({ result: text }, observation);
  };
  return {
    name: CODE_TOOL_NAME,
    replay: CODE_TOOL_REPLAY,
    agentTypes: [AGENT_IDS.ORCHESTRATOR, AGENT_IDS.GENERAL],
    description: CODE_TOOL_DESCRIPTION,
    parameters: CODE_TOOL_PARAMETERS,
    execute: async (args, context, extras) => {
      const hasCode = typeof args.code === "string" && args.code.trim() !== "";
      const hasCellId =
        typeof args.cell_id === "string" && args.cell_id.trim() !== "";
      if (hasCode === hasCellId) {
        return { error: "Provide exactly one of code or cell_id." };
      }
      const timeoutMs =
        typeof args.timeout_ms === "number" &&
        Number.isFinite(args.timeout_ms) &&
        args.timeout_ms > 0
          ? Math.floor(args.timeout_ms)
          : undefined;
      const yieldTimeMs =
        typeof args.yield_time_ms === "number" &&
        Number.isFinite(args.yield_time_ms) &&
        args.yield_time_ms >= 0
          ? Math.min(Math.floor(args.yield_time_ms), CODE_MAX_WAIT_MS)
          : undefined;
      const waitMs =
        typeof args.wait_ms === "number" &&
        Number.isFinite(args.wait_ms) &&
        args.wait_ms >= 0
          ? Math.min(Math.floor(args.wait_ms), CODE_MAX_WAIT_MS)
          : undefined;
      const cursor =
        typeof args.cursor === "number" &&
        Number.isSafeInteger(args.cursor) &&
        args.cursor >= 0
          ? args.cursor
          : undefined;
      try {
        const registry = await resolveRegistry();
        const observation = hasCode
          ? await registry.startCell(args.code as string, context, {
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              ...(yieldTimeMs !== undefined ? { yieldTimeMs } : {}),
              ...(extras?.signal ? { signal: extras.signal } : {}),
              ...(extras?.onUpdate ? { onToolUpdate: extras.onUpdate } : {}),
              ...(extras?.onHeld ? { onHeld: extras.onHeld } : {}),
            })
          : await registry.waitCell((args.cell_id as string).trim(), context, {
              ...(waitMs !== undefined ? { waitMs } : {}),
              ...(cursor !== undefined ? { afterCursor: cursor } : {}),
              ...(args.terminate === true ? { terminate: true } : {}),
              ...(extras?.signal ? { signal: extras.signal } : {}),
              ...(extras?.onHeld ? { onHeld: extras.onHeld } : {}),
            });
        const result = resultForObservation(
          observation,
          hasCellId && args.terminate === true,
          workerCodeMode(context.agentType),
        );
        const detached = observation.detachedCellId;
        if (!detached) return result;
        const before = `[Cell ${detached} keeps running as a background job; you will be told with its output when it ends. This cell ran in a fresh code session: files are unchanged, but variables from earlier cells are gone.]\n`;
        return "error" in result && result.error !== undefined
          ? { ...result, error: `${before}${result.error}` }
          : { ...result, result: `${before}${String((result as { result?: unknown }).result ?? "")}` };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
};

