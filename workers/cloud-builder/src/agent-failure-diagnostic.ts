import {
  CLOUD_MODEL_DIAGNOSTIC_SENTINELS,
  type CloudModelDiagnosticCode,
} from "@stella/contracts/cloud-model-diagnostic";

export type AgentFailureDiagnosticCode =
  | "execution_missing"
  | "tool_state_boundary"
  | "broker_handoff"
  | "turn_input"
  | "workspace_boundary"
  | "privilege_probe"
  | "conversation_history"
  | "model_resolution"
  | CloudModelDiagnosticCode
  | "broker_response"
  | "capture_wrapper"
  | "capture_exit"
  | "code_install"
  | "container_start"
  | "workspace_reset"
  | "unknown";

// The platform resets a Durable Object that overruns its CPU or memory budget, restarts it
// for a deploy, or loses its connection; every call in flight then fails with one of these.
const DURABLE_OBJECT_RESET =
  /durable object (?:exceeded its (?:cpu time|memory) limit|is overloaded)|network connection lost|internal error in durable object storage|durable object storage operation exceeded timeout/iu;

const MEMORY_RESET = /worker exceeded (?:its )?memory limit|durable object(?:'s isolate)? exceeded its memory limit/iu;
const DEPLOY_RESET = /(?:sandbox|owner)'s code was superseded by a deploy|durable object reset because its code was updated/iu;

export const isDurableObjectResetFailure = (detail: string): boolean =>
  DURABLE_OBJECT_RESET.test(detail) || DEPLOY_RESET.test(detail) || MEMORY_RESET.test(detail);

// A reset can reject in-flight calls after they committed. Only use for reads or
// operations deduplicated by a stable identity, and obtain a fresh stub each time.
export const retryAfterDeploy = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!DEPLOY_RESET.test(detail) && !MEMORY_RESET.test(detail)) throw error;
    await scheduler.wait(1_000);
    return await operation();
  }
};

export const classifyAgentFailureDiagnostic = (
  detail: string,
): AgentFailureDiagnosticCode => {
  const lines = new Set(detail.split(/\r?\n/u).map((line) => line.trim()));
  for (const [code, sentinel] of Object.entries(
    CLOUD_MODEL_DIAGNOSTIC_SENTINELS,
  ) as Array<[CloudModelDiagnosticCode, string]>) {
    if (
      lines.has(sentinel) ||
      lines.has(`error: ${sentinel}`) ||
      lines.has(`Error: ${sentinel}`) ||
      lines.has(`error: (FiberFailure) Error: ${sentinel}`)
    ) {
      return code;
    }
  }
  const value = detail.toLowerCase();
  if (isDurableObjectResetFailure(detail)) return "workspace_reset";
  if (value.includes("could not install stella's code bundle")) {
    return "code_install";
  }
  if (
    value.includes("sandbox container did not become ready") ||
    value.includes("agent container prewarm did not settle")
  ) {
    return "container_start";
  }
  if (
    /cannot read (?:properties|property) of undefined.*(?:engine|execution)/u.test(
      value,
    ) ||
    /execution.*(?:missing|undefined|invalid)/u.test(value)
  ) {
    return "execution_missing";
  }
  if (value.includes("cloud tool directory")) {
    return "tool_state_boundary";
  }
  if (
    value.includes("turn broker handoff") ||
    value.includes("turn broker credentials")
  ) {
    return "broker_handoff";
  }
  if (
    value.includes("turn-input.json") ||
    value.includes("turn input")
  ) {
    return "turn_input";
  }
  if (
    value.includes("cloud workspace") ||
    value.includes("workspace root")
  ) {
    return "workspace_boundary";
  }
  if (
    value.includes("cloud privilege") ||
    value.includes("setpriv") ||
    value.includes("no_new_privs")
  ) {
    return "privilege_probe";
  }
  if (value.includes("conversation history")) {
    return "conversation_history";
  }
  if (
    value.includes("cloud model") ||
    value.includes("managed model") ||
    value.includes("model resolver") ||
    value.includes("execution route")
  ) {
    return "model_resolution";
  }
  if (
    value.includes("turn credential broker response") ||
    value.includes("turn credential broker denied")
  ) {
    return "broker_response";
  }
  if (
    value.includes("captured session wrapper") ||
    value.includes("capture wrapper")
  ) {
    return "capture_wrapper";
  }
  if (
    value.includes("captured session exit code") ||
    value.includes("capture exit")
  ) {
    return "capture_exit";
  }
  return "unknown";
};

const AGENT_FAILURE_REASONS: Partial<Record<AgentFailureDiagnosticCode, string>> = {
  code_install:
    "its cloud workspace could not load Stella's code, which happens while a Stella update is being deployed",
  container_start: "its cloud workspace did not start in time",
  workspace_reset:
    "its cloud workspace restarted while the turn was starting, and a retry hit the same restart",
  execution_missing: "the cloud could not tell which engine should run it",
  tool_state_boundary: "its cloud tools could not be prepared",
  broker_handoff: "its cloud workspace did not receive its credentials",
  broker_response: "its cloud workspace's credentials were refused",
  turn_input: "its cloud workspace did not receive its instructions",
  workspace_boundary: "its cloud workspace could not be prepared",
  privilege_probe: "its cloud workspace failed a security check",
  conversation_history: "its conversation history could not be loaded",
  model_resolution: "the cloud could not resolve its model",
  capture_wrapper: "its session could not be recorded",
  capture_exit: "its session exited unexpectedly",
};

const failureExcerpt = (detail: string | undefined): string | null => {
  const line = (detail ?? "")
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .pop();
  if (!line) return null;
  const cleaned = line
    .replace(/^(?:error|uncaught|\(fiberfailure\))[:\s]+/giu, "")
    .replace(/https?:\/\/\S+/giu, "a URL")
    .replace(/(?:\/[\w.@-]+){2,}/gu, "a path")
    .replace(/[A-Za-z0-9+/_=-]{24,}/gu, "…")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.:;,\s]+$/u, "");
  if (!cleaned) return null;
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
};

export const agentFailureMessage = (
  code: AgentFailureDiagnosticCode,
  turnId: string,
  detail?: string,
): string => {
  const reason =
    AGENT_FAILURE_REASONS[code] ??
    (code.startsWith("model_")
      ? "it could not reach its model from the cloud"
      : null);
  if (reason) {
    return `The agent stopped because ${reason}. Try again. (cloud turn ${turnId})`;
  }
  const excerpt = failureExcerpt(detail);
  return excerpt
    ? `The agent stopped in the cloud: ${excerpt}. Try again. (cloud turn ${turnId})`
    : `The agent stopped in the cloud without saying why. Try again. (cloud turn ${turnId})`;
};
