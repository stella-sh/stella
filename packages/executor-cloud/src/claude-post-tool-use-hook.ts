import {
  claudeCodePostToolUseHookResponse,
  claudeCodePreToolUseHookResponse,
} from "@stella/runtime/kernel/integrations/claude-code-output-redaction.js";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
let event: unknown = null;
try {
  event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
} catch {
  event = null;
}
const body = event as { hook_event_name?: unknown } | null;
const response = body?.hook_event_name === "PreToolUse"
  ? claudeCodePreToolUseHookResponse(event)
  : await claudeCodePostToolUseHookResponse(event, () => false);
process.stdout.write(JSON.stringify(response));
