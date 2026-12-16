import {
  BACKGROUND_WORK_COMMAND_CHARS,
  BACKGROUND_WORK_COMMANDS_MAX,
} from "@stella/executor-cloud/code-wake-protocol";
import { validWakers, WAITING_FOR_MAX_CHARS } from "@stella/contracts/agent-waiting";
import type { TurnBrokerTurnStateCheckpointReceipt } from "@stella/contracts/turn-credential-broker";
import type { AgentExecutorResult } from "./shared/types.js";
import { parseTurnStateCheckpointRequest } from "../turn-state-checkpoint.js";

export const AGENT_HISTORY_RESPONSE_MAX_BYTES = 5 * 1024 * 1024;

export const validBuilderFallbackMessages = (
  value: unknown,
): value is Array<{ ordinal: number; role: string; payloadJson: string }> => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_024)
    return false;
  let bytes = 0;
  return value.every((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return false;
    const row = entry as Record<string, unknown>;
    if (
      Object.keys(row).sort().join(",") !== "ordinal,payloadJson,role" ||
      row.ordinal !== index ||
      typeof row.role !== "string" ||
      !["user", "assistant", "toolResult"].includes(row.role) ||
      typeof row.payloadJson !== "string"
    )
      return false;
    bytes += new TextEncoder().encode(row.payloadJson).byteLength;
    if (bytes > AGENT_HISTORY_RESPONSE_MAX_BYTES) return false;
    try {
      const payload = JSON.parse(row.payloadJson) as { role?: unknown };
      return payload?.role === row.role;
    } catch {
      return false;
    }
  });
};

export const validTurnStateCheckpointReceipt = (
  value: unknown,
): value is TurnBrokerTurnStateCheckpointReceipt => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  const allowed = new Set(["operationId", "historyCursor", "manifestId"]);
  return (
    Object.keys(receipt).every((key) => allowed.has(key)) &&
    typeof receipt.operationId === "string" &&
    /^[0-9a-f]{64}$/u.test(receipt.operationId) &&
    typeof receipt.historyCursor === "string" &&
    /^(?:v1:empty|v1:[0-9a-f]{64})$/u.test(receipt.historyCursor) &&
    (!Object.hasOwn(receipt, "manifestId") ||
      (typeof receipt.manifestId === "string" &&
        /^[0-9a-f]{64}$/u.test(receipt.manifestId)))
  );
};

const validBackgroundWork = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const work = value as Record<string, unknown>;
  return (
    Object.keys(work).every((key) =>
      ["running", "commands", "restartEventId", "incarnation", "revision"].includes(key),
    ) &&
    typeof work.incarnation === "string" &&
    /^[A-Za-z0-9-]{1,64}$/u.test(work.incarnation) &&
    Number.isSafeInteger(work.revision) &&
    Number(work.revision) >= 0 &&
    Number.isSafeInteger(work.running) &&
    Number(work.running) > 0 &&
    typeof work.restartEventId === "string" &&
    /^restart-shells:[0-9a-f]{48}$/u.test(work.restartEventId) &&
    Array.isArray(work.commands) &&
    work.commands.length <= BACKGROUND_WORK_COMMANDS_MAX &&
    work.commands.every(
      (command) => typeof command === "string" && command.length <= BACKGROUND_WORK_COMMAND_CHARS,
    )
  );
};

export const parseAgentExecutorResult = (
  value: unknown,
): AgentExecutorResult | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  const allowed = new Set([
    "outcome",
    "ok",
    "finalText",
    "error",
    "waitingFor",
    "wakers",
    "finished",
    "admitted",
    "backgroundWork",
    "workspaceSave",
    "waitingReply",
    "usage",
    "checkpointPolicy",
    "checkpointMs",
    "timings",
    "turnStateCheckpoint",
    "builderFallback",
  ]);
  const boundedOutput = (candidate: unknown): candidate is string =>
    typeof candidate === "string" &&
    new TextEncoder().encode(candidate).byteLength <= 4 * 1024 * 1024;
  if (
    !Object.keys(result).every((key) => allowed.has(key)) ||
    (result.outcome !== undefined && result.outcome !== "completed") ||
    typeof result.ok !== "boolean" ||
    (result.finalText !== undefined && !boundedOutput(result.finalText)) ||
    (result.error !== undefined && !boundedOutput(result.error)) ||
    (result.waitingFor !== undefined && typeof result.waitingFor !== "string") ||
    (result.finished !== undefined && result.finished !== true) ||
    (result.usage !== undefined &&
      (!result.usage ||
        typeof result.usage !== "object" ||
        Array.isArray(result.usage))) ||
    (result.checkpointMs !== undefined &&
      (!Number.isSafeInteger(result.checkpointMs) ||
        Number(result.checkpointMs) < 0)) ||
    (result.checkpointPolicy !== undefined &&
      result.checkpointPolicy !== "preserve_prior" &&
      result.checkpointPolicy !== "builder_fallback")
  ) {
    return null;
  }
  if (typeof result.waitingFor === "string" && result.waitingFor.length > WAITING_FOR_MAX_CHARS) {
    result.waitingFor = result.waitingFor.slice(0, WAITING_FOR_MAX_CHARS);
  }
  if (
    result.admitted !== undefined &&
    !(
      Array.isArray(result.admitted) &&
      result.admitted.length <= 200 &&
      result.admitted.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256)
    )
  ) {
    delete result.admitted;
  }
  if (result.backgroundWork !== undefined && !validBackgroundWork(result.backgroundWork)) delete result.backgroundWork;
  if (result.workspaceSave !== undefined) {
    const save = result.workspaceSave as Record<string, unknown> | null;
    const reason = (value: unknown) => value === undefined || (typeof value === "string" && value.length > 0);
    if (!save || typeof save !== "object" || Array.isArray(save) ||
        !Object.keys(save).every((key) => key === "world" || key === "drive") || !reason(save.world) || !reason(save.drive)) {
      // Unreadable: treat as a failed save so the workspace is held rather than dropped.
      result.workspaceSave = { world: "The workspace save could not be confirmed." };
    } else {
      result.workspaceSave = {
        ...(typeof save.world === "string" ? { world: save.world.slice(0, 2_000) } : {}),
        ...(typeof save.drive === "string" ? { drive: save.drive.slice(0, 2_000) } : {}),
      };
    }
  }
  if (result.wakers !== undefined && !validWakers(result.wakers)) delete result.wakers;
  if (result.timings !== undefined) {
    const timings = result.timings;
    const valid =
      !!timings &&
      typeof timings === "object" &&
      !Array.isArray(timings) &&
      Object.keys(timings).length <= 64 &&
      Object.entries(timings).every(
        ([key, at]) =>
          /^[A-Za-z]{1,64}$/u.test(key) && Number.isSafeInteger(at),
      );
    if (!valid) delete result.timings;
  }

  if (result.checkpointPolicy === "builder_fallback") {
    if (
      !result.builderFallback ||
      typeof result.builderFallback !== "object" ||
      Array.isArray(result.builderFallback)
    ) {
      return null;
    }
    const fallback = result.builderFallback as Record<string, unknown>;
    if (
      !Object.keys(fallback).every((key) =>
        ["historyCursor", "messages", "nativeCheckpoint"].includes(key),
      ) ||
      typeof fallback.historyCursor !== "string" ||
      !validBuilderFallbackMessages(fallback.messages) ||
      !parseTurnStateCheckpointRequest({
        schemaVersion: 1,
        historyCursor: fallback.historyCursor,
        ...(fallback.nativeCheckpoint !== undefined
          ? { nativeCheckpoint: fallback.nativeCheckpoint }
          : {}),
      }) ||
      result.turnStateCheckpoint !== undefined
    ) {
      return null;
    }
  } else if (result.builderFallback !== undefined) {
    return null;
  }

  if (result.checkpointPolicy === "preserve_prior") {
    if (result.turnStateCheckpoint !== undefined) return null;
  } else if (
    result.checkpointPolicy !== "builder_fallback" &&
    !validTurnStateCheckpointReceipt(result.turnStateCheckpoint)
  ) {
    return null;
  }
  return result as AgentExecutorResult;
};
