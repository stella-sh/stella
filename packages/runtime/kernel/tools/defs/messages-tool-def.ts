import { contentTypeFromName } from "@stella/contracts/attachment-content-type";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";

export const MESSAGES_TOOL_NAME = "messages";

export const MESSAGES_TOOL_ACTIONS = ["people", "read", "send", "add", "respond", "emotes", "make_emote"] as const;

export const MESSAGES_SEARCH_TERMS = [
  "messages",
  "message a friend",
  "send to friend",
  "friends",
  "group chat",
  "team channel",
  "friend request",
  "dm",
  "emote",
  "custom emoji",
] as const;

export const MESSAGES_TOOL_DESCRIPTOR = {
  name: MESSAGES_TOOL_NAME,
  label: "Messages",
  workingText: "Checking Messages",
  description:
    "Messages: the user's conversations in Stella with their friends, groups and teams (Stella's own, not SMS or another app). You act there only for the user.\n" +
    "- people: friends (name, @handle, the user's nickname for them), groups, teams with their channels, unread counts, and friend requests.\n" +
    "- read: one conversation (`to`), oldest first; `before` (a message's seq) pages back, `limit` up to 100.\n" +
    "- send: goes at once to the real people in `to`, as the user, with a small mark saying Stella sent it: `text`, and/or `files` (paths of files on this computer, or Drive files as `stella://drive/<path>`), and/or `view` (the slug of a View or App from this chat: its link goes in the message and opens for anyone who has it).\n" +
    "- `to` is a friend's name, @handle or the user's nickname for them, a group's title, `team/#channel`, or an id from people. A `to` that is unclear or matches no one sends nothing and lists the candidates.\n" +
    "- add: a friend request to `handle`. respond: accepts or declines (`accept`) the request from `to`.\n" +
    "- emotes: the user's own emotes and each Team's (a Team's work only in its channels). make_emote: makes a small picture emote from `prompt` (an original subject, a few words) and keeps it as the user's, named `name` or a suggested one; it is billed as one image. Use an emote by writing `:name:` in a message's text.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: MESSAGES_TOOL_ACTIONS },
      to: { type: "string", description: "read/send/respond: who or which conversation." },
      text: { type: "string", description: "send: the message, written as the user would." },
      files: { type: "array", items: { type: "string" }, description: "send: files to attach (up to 10)." },
      view: { type: "string", description: "send: slug of a View or App to send as a link." },
      limit: { type: "number", description: "read: how many messages." },
      before: { type: "number", description: "read: only messages before this seq." },
      handle: { type: "string", description: "add: their @handle." },
      accept: { type: "boolean", description: "respond: true accepts, false declines." },
      prompt: { type: "string", description: "make_emote: what the emote shows, e.g. a sleepy owl with a coffee mug." },
      name: { type: "string", description: "make_emote: its name (lowercase letters, digits and _), without the colons." },
    },
    required: ["action"],
  },
} as const;

export type MessagesToolCallName = "social.tool" | "social.attach" | "shares.saveView";

export const MESSAGES_TOOL_CALLS: readonly MessagesToolCallName[] = ["social.tool", "social.attach", "shares.saveView"];

export type MessagesLocalFile = { name: string; bytes: Uint8Array };

export type MessagesToolIo = {
  call: (name: MessagesToolCallName, args: Record<string, unknown>) => Promise<unknown>;
  /** Where a path is in the user's Drive, or null when it isn't a Drive path. */
  drivePath: (path: string) => string | null;
  /** Reads a file that is on this machine for upload, or null when it isn't here; absent where there are no local files. */
  readLocal?: (path: string) => Promise<MessagesLocalFile | null>;
  upload?: (url: string, headers: Record<string, string>, bytes: Uint8Array, contentType: string) => Promise<void>;
  conversationId?: string;
  clientId?: string;
  /** The calling task's thread id, so the backend can hold a task to what it was started for. */
  task?: string;
  /** The messages agent of an @stella mention: Drive files only, no files from this machine and no Views. */
  replyOnly?: boolean;
};

const DRIVE_LINK_PREFIX = "stella://drive/";

/** A path inside the Drive with `.` and empty parts dropped, or null when it would climb out of it (`..`). */
export const cleanDrivePath = (inside: string): string | null => {
  const parts = inside.split(/[/\\]+/u).filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
};

export const drivePathFromLink = (path: string): string | null => {
  const trimmed = path.trim();
  if (!trimmed.startsWith(DRIVE_LINK_PREFIX)) return null;
  const inside = trimmed.slice(DRIVE_LINK_PREFIX.length);
  let decoded = inside;
  try {
    decoded = decodeURIComponent(inside);
  } catch {}
  return cleanDrivePath(decoded);
};

export const drivePathUnder = (root: string | undefined, path: string): string | null => {
  if (path.trim().startsWith(DRIVE_LINK_PREFIX)) return drivePathFromLink(path);
  if (!root) return null;
  const base = root.replace(/\/+$/u, "");
  return path.startsWith(`${base}/`) ? cleanDrivePath(path.slice(base.length + 1)) : null;
};

const clientIdOf = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const cleaned = value.replace(/[^\w.:-]/gu, "_");
  if (cleaned.length < 8) return undefined;
  return cleaned.length > 80 ? cleaned.slice(cleaned.length - 80) : cleaned;
};

const text = (value: unknown): string =>
  value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string"
    ? (value as { text: string }).text
    : "";

const conversationOf = (value: unknown): string | undefined => {
  const id = value && typeof value === "object" ? (value as { conversationId?: unknown }).conversationId : undefined;
  return typeof id === "string" && id ? id : undefined;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];

const viewLink = async (io: MessagesToolIo, slug: string): Promise<string> => {
  if (!io.conversationId) throw new Error("This chat has no Views to send.");
  const saved = (await io.call("shares.saveView", {
    viewId: `${io.conversationId}/${slug}`,
    visibility: "public",
  })) as { url?: unknown } | null;
  if (typeof saved?.url !== "string") throw new Error(`The View "${slug}" has no link yet.`);
  return saved.url;
};

const send = async (io: MessagesToolIo, args: Record<string, unknown>): Promise<string> => {
  const to = typeof args.to === "string" ? args.to.trim() : "";
  if (!to) return "Say who to send it to (`to`).";
  const files = strings(args.files);
  if (files.length > SOCIAL_LIMITS.attachmentsPerMessage) {
    return `A message holds up to ${SOCIAL_LIMITS.attachmentsPerMessage} files; send the rest in another message.`;
  }
  const slug = typeof args.view === "string" ? args.view.trim() : "";
  if (io.replyOnly && slug) return "Nothing sent: a View or App can't be sent from a Messages reply.";
  const drivePaths: string[] = [];
  const local: MessagesLocalFile[] = [];
  for (const file of files) {
    if (io.replyOnly) {
      const inDrive = io.drivePath(file);
      if (!inDrive) return `Nothing sent: ${file} isn't in the Drive, and only Drive files your user named can be sent from here.`;
      drivePaths.push(inDrive);
      continue;
    }
    const here = io.upload ? await io.readLocal?.(file) : null;
    if (here) {
      local.push(here);
      continue;
    }
    const inDrive = io.drivePath(file);
    if (!inDrive) return `Nothing sent: ${file} isn't ${io.readLocal ? "on this computer or " : ""}in the Drive.`;
    drivePaths.push(inDrive);
  }
  const tooBig = local.find((file) => file.bytes.byteLength > SOCIAL_LIMITS.attachmentMaxBytes);
  if (tooBig) return `Nothing sent: ${tooBig.name} is over ${SOCIAL_LIMITS.attachmentMaxBytes / (1024 * 1024)} MB.`;
  let body = typeof args.text === "string" ? args.text.trim() : "";
  if (slug) body = body ? `${body}\n${await viewLink(io, slug)}` : await viewLink(io, slug);
  if (!body && files.length === 0) return "Nothing to send: give `text`, `files` or `view`.";
  let target = to;
  const attachmentIds: string[] = [];
  if (local.length > 0) {
    const resolved = await io.call("social.tool", { action: "resolve", to });
    const conversationId = conversationOf(resolved);
    if (!conversationId) return text(resolved) || `Nothing sent: "${to}" didn't match one conversation.`;
    target = conversationId;
    for (const file of local) {
      const contentType = contentTypeFromName(file.name) ?? "application/octet-stream";
      const slot = (await io.call("social.attach", {
        conversationId,
        name: file.name,
        contentType,
        bytes: file.bytes.byteLength,
      })) as { attachmentId: string; uploadUrl: string; headers?: Record<string, string> };
      await io.upload!(slot.uploadUrl, slot.headers ?? {}, file.bytes, contentType);
      attachmentIds.push(slot.attachmentId);
    }
  }
  const clientId = clientIdOf(io.clientId);
  const result = await io.call("social.tool", {
    action: "send",
    to: target,
    ...(body ? { text: body } : {}),
    ...(drivePaths.length > 0 ? { drivePaths } : {}),
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...(clientId ? { clientId } : {}),
  });
  return text(result);
};

/** One run of the Messages tool, the same on a computer, in a cloud task and in cloud Stella; only `io` differs. */
export const runMessagesTool = async (rawArgs: unknown, given: MessagesToolIo): Promise<string> => {
  const { task: _modelTask, ...args } = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
  const task = given.task;
  const io: MessagesToolIo = given.replyOnly
    ? {
        ...given,
        readLocal: undefined,
        upload: undefined,
        call: async (name, callArgs) => {
          if (name !== "social.tool") throw new Error("Only Messages itself can be used from a Messages reply.");
          return await given.call(name, task ? { ...callArgs, task } : callArgs);
        },
      }
    : task
      ? { ...given, call: async (name, callArgs) => await given.call(name, name === "shares.saveView" ? callArgs : { ...callArgs, task }) }
      : given;
  if (args.action === "send") return await send(io, args);
  const { files: _files, view: _view, ...rest } = args;
  return text(await io.call("social.tool", rest));
};