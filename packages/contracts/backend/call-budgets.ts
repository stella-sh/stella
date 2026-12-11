import { REQUEST_BUDGET_MS } from "../request-deadline.js";
import type { CallName } from "./api.js";

export type CallBudget = { timeoutMs: number; idempotent: boolean };

const SLOW_CALLS = new Set<string>([
  "mcpServers.call",
  "integrations.run",
  "integrations.connections",
  "integrations.googleProvider",
  "integrations.setGoogleProvider",
  "integrations.status",
  "integrations.connectLink",
  "integrations.finishConnect",
  "integrations.removeAccount",
  "x.request",
  "search.web",
  "data.export",
  "email.setEnabled",
  "email.tool",
  "media.generate",
  "tts.prepare",
  "feedback.submit",
  "memory.startWipe",
  "account.reset",
  "claudeSessions.append",
  "claudeSessions.readChunk",
  "memory.files.write",
  "memory.files.read",
  "drive.finalizeUpload",
  "drive.pagePreview",
  "skills.heads",
  // Claude Code sign-ins run Claude Code itself (in a cloud sandbox for up to 120 s, or on a
  // computer), and signing an account out of the cloud runs its logout.
  "engines.startClaudeCloudLogin",
  "engines.finishClaudeCloudLogin",
  "engines.startClaudeDeviceLogin",
  "engines.finishClaudeDeviceLogin",
  "engines.signOutClaudeCloud",
  "engines.disconnect",
  // Safe to resend only because clients always attach a request id (the server replays its receipt).
  "schedules.reminderDone",
  "schedules.reminderSnooze",
]);

const LOOKUP_SUFFIXES = [
  "get",
  "list",
  "recent",
  "status",
  "latest",
  "identity",
  "ping",
  "directory",
  "running",
  "pending",
  "detail",
  "catalog",
  "connections",
  "actions",
  "models",
  "listModels",
  "policy",
  "zone",
  "reminders",
  "wipeStatus",
  "resetStatus",
  "preference",
  "github",
  "access",
  "webRenderer",
  "feed",
  "forConversation",
  "forDevice",
  "forThread",
  "job",
  "jobs",
  "files",
  "fileUrl",
  "realtimeConfig",
  "locateDeviceFiles",
  "read",
];

const IDEMPOTENT_CALLS = new Set<string>([
  "conversations.bootstrap",
  "agentThreads.handoff",
  "agentThreads.move",
  "devices.register",
  "devices.identity",
  "agentReports.acknowledge",
  "agentThreads.acknowledgeDelivery",
  "usageLimits.note",
  "schedules.reportZone",
  "engines.reportClaudeLogins",
  "drive.prepareUpload",
  "drive.recordDeviceFiles",
  "preferences.set",
  "memory.files.read",
  "claudeSessions.readChunk",
  "skills.heads",
]);

const isLookup = (name: string): boolean => {
  const verb = name.slice(name.lastIndexOf(".") + 1);
  return LOOKUP_SUFFIXES.includes(verb);
};

export const backendCallBudget = (name: CallName | string): CallBudget => {
  if (SLOW_CALLS.has(name)) {
    return { timeoutMs: REQUEST_BUDGET_MS.slow, idempotent: IDEMPOTENT_CALLS.has(name) };
  }
  if (isLookup(name)) return { timeoutMs: REQUEST_BUDGET_MS.lookup, idempotent: true };
  return { timeoutMs: REQUEST_BUDGET_MS.call, idempotent: IDEMPOTENT_CALLS.has(name) };
};
