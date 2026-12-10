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
  "engines.startClaudeCloudLogin",
  "engines.finishClaudeCloudLogin",
  "engines.startClaudeDeviceLogin",
  "engines.finishClaudeDeviceLogin",
  "engines.signOutClaudeCloud",
  "engines.disconnect",
  "schedules.reminderDone",
  "schedules.reminderSnooze",
  "social.tool",
  "social.search",
  "social.attachDriveFile",
  "social.createGroup",
  "social.addMembers",
  "social.addCommunityMembers",
  "social.acceptInvite",
  "social.setProfile",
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
  "usageLimits.note",
  "schedules.reportZone",
  "engines.reportClaudeLogins",
  "drive.prepareUpload",
  "drive.recordDeviceFiles",
  "preferences.set",
  "memory.files.read",
  "claudeSessions.readChunk",
  "skills.heads",
  "social.send",
  "social.markRead",
  "social.focus",
  "social.typing",
  "social.setNotify",
  "social.history",
  "social.pins",
  "social.members",
  "social.bans",
  "social.lookup",
  "social.handleAvailable",
  "social.previewInvite",
  "social.browseChannels",
  "social.attachmentUrl",
]);

const REPLAYED_BY_REQUEST_ID = new Set<string>(["schedules.reminderDone", "schedules.reminderSnooze"]);

/** Creating calls that return the first result for a repeated clientId. */
const REPLAYED_BY_CLIENT_ID = new Set<string>(["social.createGroup", "social.createCommunity", "social.createChannel", "social.createInvite"]);

const carriesRequestId = (args: unknown): boolean =>
  typeof args === "object" && args !== null && typeof (args as { requestId?: unknown }).requestId === "string";

const carriesClientId = (args: unknown): boolean =>
  typeof args === "object" && args !== null && typeof (args as { clientId?: unknown }).clientId === "string";

const isIdempotent = (name: string, args: unknown): boolean =>
  IDEMPOTENT_CALLS.has(name) ||
  (REPLAYED_BY_REQUEST_ID.has(name) && carriesRequestId(args)) ||
  (REPLAYED_BY_CLIENT_ID.has(name) && carriesClientId(args));

const isLookup = (name: string): boolean => {
  const verb = name.slice(name.lastIndexOf(".") + 1);
  return LOOKUP_SUFFIXES.includes(verb);
};

export const backendCallBudget = (name: CallName | string, args?: unknown): CallBudget => {
  if (SLOW_CALLS.has(name)) {
    return { timeoutMs: REQUEST_BUDGET_MS.slow, idempotent: isIdempotent(name, args) };
  }
  if (isLookup(name)) return { timeoutMs: REQUEST_BUDGET_MS.lookup, idempotent: true };
  return { timeoutMs: REQUEST_BUDGET_MS.call, idempotent: isIdempotent(name, args) };
};
