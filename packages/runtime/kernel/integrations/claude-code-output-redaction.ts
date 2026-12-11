import {
  redactSecretFingerprints,
  type SecretFingerprints,
} from "@stella/contracts/secret-redaction";
import { sanitizeToolVisibleText } from "../tools/safety.js";
import { currentSecureValueFingerprints } from "../shared/secure-value-redaction.js";
import { memorySyncNoteForFile } from "../memory/memory-sync-note.js";
import { keychainSettingsChangeMessage } from "../tools/keychain-guard.js";

const FILE_TOOLS = new Set(["Read", "Grep", "Glob", "NotebookRead"]);
const BINARY_KEYS = new Set(["base64", "data"]);
const MAX_DEPTH = 12;

const redactValue = (
  value: unknown,
  codeFile: boolean,
  fingerprints: SecretFingerprints,
  depth: number,
): unknown => {
  if (depth > MAX_DEPTH) return value;
  if (typeof value === "string") {
    const redacted = redactSecretFingerprints(
      sanitizeToolVisibleText(value, { codeFile }),
      fingerprints,
    );
    return redacted === value ? value : redacted;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const redacted = redactValue(entry, codeFile, fingerprints, depth + 1);
      if (redacted !== entry) changed = true;
      return redacted;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const redacted = BINARY_KEYS.has(key)
        ? entry
        : redactValue(entry, codeFile, fingerprints, depth + 1);
      if (redacted !== entry) changed = true;
      next[key] = redacted;
    }
    return changed ? next : value;
  }
  return value;
};

export const redactClaudeCodeToolOutput = async (
  toolName: string,
  output: unknown,
): Promise<{ changed: boolean; output: unknown }> => {
  const fingerprints = await currentSecureValueFingerprints();
  const next = redactValue(output, FILE_TOOLS.has(toolName), fingerprints, 0);
  return { changed: next !== output, output: next };
};

export const claudeCodePostToolUseHookResponse = async (
  input: unknown,
  isStellaTool: (toolName: string) => boolean = (toolName) =>
    toolName.startsWith("mcp__"),
  note?: string,
): Promise<Record<string, unknown>> => {
  const body = input as {
    hook_event_name?: unknown;
    tool_name?: unknown;
    tool_input?: unknown;
    tool_response?: unknown;
  } | null;
  if (
    !body ||
    body.hook_event_name !== "PostToolUse" ||
    typeof body.tool_name !== "string" ||
    isStellaTool(body.tool_name) ||
    body.tool_response === undefined
  ) {
    return {};
  }
  const written = FILE_WRITE_TOOLS.has(body.tool_name)
    ? writtenFilePath(body.tool_input)
    : undefined;
  const [{ changed, output }, memoryNote] = await Promise.all([
    redactClaudeCodeToolOutput(body.tool_name, body.tool_response),
    written ? memorySyncNoteForFile(written) : Promise.resolve(undefined),
  ]);
  const additionalContext = [memoryNote, note].filter((text): text is string => Boolean(text?.trim())).join("\n");
  if (!changed && !additionalContext) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      ...(changed ? { updatedToolOutput: output } : {}),
      ...(additionalContext ? { additionalContext } : {}),
    },
  };
};

export const CLAUDE_CODE_GUARDED_SHELL_TOOLS = "Bash";

/**
 * Claude Code runs with its background deadline lifted (`CLAUDE_CODE_LONG_RUN_ENV`), which also lifts its default
 * foreground wait; a Bash call that names no wait gets the usual two minutes here, and one still running then moves to
 * the background as before.
 */
export const CLAUDE_CODE_DEFAULT_FOREGROUND_WAIT_MS = 120_000;

export const claudeCodePreToolUseHookResponse = (input: unknown): Record<string, unknown> => {
  const body = input as { hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown } | null;
  if (!body || body.hook_event_name !== "PreToolUse" || body.tool_name !== CLAUDE_CODE_GUARDED_SHELL_TOOLS) return {};
  const toolInput = body.tool_input && typeof body.tool_input === "object" ? (body.tool_input as Record<string, unknown>) : {};
  const command = toolInput.command;
  const blocked = typeof command === "string" ? keychainSettingsChangeMessage(command) : null;
  if (blocked) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: blocked,
      },
    };
  }
  if (toolInput.timeout !== undefined || toolInput.run_in_background === true) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...toolInput, timeout: CLAUDE_CODE_DEFAULT_FOREGROUND_WAIT_MS },
    },
  };
};

const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const writtenFilePath = (input: unknown): string | undefined => {
  if (!input || typeof input !== "object") return undefined;
  const record = input as { file_path?: unknown; notebook_path?: unknown };
  const value = record.file_path ?? record.notebook_path;
  return typeof value === "string" && value ? value : undefined;
};
