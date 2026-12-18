import { showsImageCard } from "@stella/contracts/native-api-tools";
import { t, tPlural } from "./i18n-service.js";
import type { DisplayPayload } from "@stella/contracts/desktop/display-payload";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import {
  isSilentAssistantChatEvent,
  isUiHiddenChatMessagePayload,
} from "@stella/contracts/chat-event-visibility";
import {
  isMapRouteArtifact,
  type MapRouteArtifact,
} from "@stella/contracts/map-artifact";

export type MobileAgentWorkPayload = {
  kind: "agent-work";
  state: "running" | "done";

  agentIds: string[];

  total: number;
  completed: number;

  title: string;

  subtitle: string;

  followUp?: boolean;
  createdAt: number;

  agents?: MobileAgentWorkFileSection[];
};

export type MobileAgentWorkFileSection = {
  agentId: string;

  title: string;

  files: DisplayPayload[];

  summary?: string;
};

export type MobileSyncArtifact =
  | DisplayPayload
  | MobileAgentWorkPayload
  | MapRouteArtifact;
export type MobileSyncArtifactEntry =
  | MobileSyncArtifact
  | { id: string; payload: MobileSyncArtifact };

export type MobileToolStep = {
  id: string;
  toolName: string;
  status: "completed" | "error";

  args?: Record<string, string>;

  resultPreview?: string;
};

export type MobileTask = {
  id: string;
  title: string;
  status: "running" | "completed" | "error" | "canceled";

  statusText?: string;
  createdAt: number;
  completedAt?: number;

  assistantMessages: string[];

  reasoningSummaries: string[];
};

export type LocalChatSyncMessageWithArtifacts = {
  localMessageId: string;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
  sourceMessageId: string;
  sourceTimestamp: number;
  sequence?: number;
  requestId?: string;
  deviceId?: string;
  artifacts?: MobileSyncArtifactEntry[];

  toolSteps?: MobileToolStep[];

  tasks?: MobileTask[];
};

type MobileArtifactOptions = {
  includeDeveloperArtifacts?: boolean;
};

const ARTIFACT_LIMIT_PER_MESSAGE = 8;

type ArtifactEventRecord = {
  _id?: string;
  timestamp: number;
  sequence?: number;
  type: string;
  payload?: Record<string, unknown>;
};

type ArtifactMessageRecord = {
  _id: string;
  timestamp: number;
  sequence?: number;
  type: string;
  deviceId?: string;
  requestId?: string;
  payload?: Record<string, unknown>;
  toolEvents: readonly ArtifactEventRecord[];
};

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "avif",
  "gif",
  "bmp",
  "svg",
  "ico",
  "tif",
  "tiff",
]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "opus", "weba", "m4a", "aac", "flac", "aiff", "aif", "caf"]);
const MODEL3D_EXTS = new Set(["glb", "gltf", "obj", "stl"]);
const MARKDOWN_EXTS = new Set(["md", "mdx"]);
const PDF_EXTS = new Set(["pdf"]);
const OFFICE_DOC_EXTS = new Set(["doc", "docx"]);
const OFFICE_SHEET_EXTS = new Set(["xlsx", "xlsm"]);
const OFFICE_SLIDES_EXTS = new Set(["ppt", "pptx"]);
const DELIMITED_TABLE_EXTS = new Set(["csv", "tsv"]);
const DEVELOPER_EXTS = new Set([
  "c",
  "cc",
  "cpp",
  "cs",
  "css",
  "go",
  "h",
  "hpp",
  "html",
  "java",
  "js",
  "jsx",
  "json",
  "kt",
  "mjs",
  "php",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "swift",
  "toml",
  "ts",
  "tsx",
  "vue",
  "xml",
  "yaml",
  "yml",
]);

const HTML_OUTPUT_PATH_RE =
  /(?:^|\/)(?:\.stella|state)\/outputs\/(?:.+\/)?([^/]+)\.html$/;

const DECLARED_OUTPUTS_RE = /(?:^|[\\/])(?:\.stella|state)[\\/]outputs[\\/]/;

const isDeclaredOutputPath = (filePath: string): boolean =>
  DECLARED_OUTPUTS_RE.test(filePath);

const asNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const textFromPayload = (payload?: Record<string, unknown>): string => {
  const text = payload?.contextText ?? payload?.text;
  return typeof text === "string" ? text.trim() : "";
};

const extensionOf = (filePath: string): string | null => {
  const cleaned = filePath.trim().split(/[?#]/)[0] ?? filePath.trim();
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const tail = slash === -1 ? cleaned : cleaned.slice(slash + 1);
  const dot = tail.lastIndexOf(".");
  if (dot <= 0 || dot === tail.length - 1) return null;
  return tail.slice(dot + 1).toLowerCase();
};

const basenameOf = (filePath: string): string => {
  const cleaned = filePath.trim().split(/[?#]/)[0] ?? filePath.trim();
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return slash === -1 ? cleaned : cleaned.slice(slash + 1);
};

const titleFromHtmlSlug = (slug: string): string => {
  const title = slug
    .trim()
    .split("-")
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
  return title || t("desktop.agentWork.canvas");
};

const isDelegatedToolResult = (event: ArtifactEventRecord): boolean => {
  if (event.type !== "tool_result") return false;
  const agentType = asNonEmptyString(event.payload?.agentType);
  return agentType != null && agentType !== "orchestrator";
};

const artifactKey = (payload: DisplayPayload): string => {
  switch (payload.kind) {
    case "canvas-html":
      return `canvas:${payload.filePath}`;
    case "url":
      return `url:${payload.tabId}:${payload.url}`;
    case "office":
      return `office:${payload.previewRef.sourcePath}`;
    case "markdown":
    case "source-diff":
    case "file-artifact":
    case "pdf":
    case "folder":
      return `${payload.kind}:${payload.filePath}`;
    case "trash":
      return `trash:${payload.createdAt ?? ""}`;
    case "media":
      switch (payload.asset.kind) {
        case "image":
          return `image:${payload.asset.filePaths.join("|")}`;
        case "video":
        case "audio":
        case "model3d":
        case "download":
          return `${payload.asset.kind}:${payload.asset.filePath}`;
        case "text":
          return `text:${payload.createdAt}:${payload.asset.text}`;
      }
  }
};

const pushArtifact = (
  artifacts: MobileSyncArtifact[],
  seen: Set<string>,
  payload: DisplayPayload | null,
) => {
  if (!payload) return;
  const key = artifactKey(payload);
  if (seen.has(key)) return;
  seen.add(key);
  artifacts.push(payload);
};

const payloadFromFilePath = (
  filePath: string,
  createdAt: number,
  options?: MobileArtifactOptions,
): DisplayPayload | null => {
  const htmlMatch = HTML_OUTPUT_PATH_RE.exec(filePath);
  if (htmlMatch) {
    const slug = htmlMatch[1]!;
    return {
      kind: "canvas-html",
      filePath,
      title: titleFromHtmlSlug(slug),
      slug,
      createdAt,
    };
  }

  const ext = extensionOf(filePath);
  if (!ext) return null;
  if (MARKDOWN_EXTS.has(ext)) {
    return {
      kind: "markdown",
      filePath,
      title: basenameOf(filePath),
      createdAt,
    };
  }
  if (PDF_EXTS.has(ext)) {
    return { kind: "pdf", filePath, title: basenameOf(filePath) };
  }
  if (IMAGE_EXTS.has(ext)) {
    return {
      kind: "media",
      asset: { kind: "image", filePaths: [filePath] },
      createdAt,
    };
  }
  if (VIDEO_EXTS.has(ext)) {
    return { kind: "media", asset: { kind: "video", filePath }, createdAt };
  }
  if (AUDIO_EXTS.has(ext)) {
    return { kind: "media", asset: { kind: "audio", filePath }, createdAt };
  }
  if (MODEL3D_EXTS.has(ext)) {
    return { kind: "media", asset: { kind: "model3d", filePath }, createdAt };
  }
  if (OFFICE_DOC_EXTS.has(ext)) {
    return {
      kind: "file-artifact",
      filePath,
      artifactKind: "office-document",
      title: basenameOf(filePath),
      createdAt,
    };
  }
  if (OFFICE_SHEET_EXTS.has(ext)) {
    return {
      kind: "file-artifact",
      filePath,
      artifactKind: "office-spreadsheet",
      title: basenameOf(filePath),
      createdAt,
    };
  }
  if (OFFICE_SLIDES_EXTS.has(ext)) {
    return {
      kind: "file-artifact",
      filePath,
      artifactKind: "office-slides",
      title: basenameOf(filePath),
      createdAt,
    };
  }
  if (DELIMITED_TABLE_EXTS.has(ext)) {
    return {
      kind: "file-artifact",
      filePath,
      artifactKind: "delimited-table",
      title: basenameOf(filePath),
      createdAt,
    };
  }
  if (DEVELOPER_EXTS.has(ext) && options?.includeDeveloperArtifacts === true) {
    return {
      kind: "source-diff",
      filePath,
      title: basenameOf(filePath),
      createdAt,
    };
  }
  return null;
};

const imageGenPayload = (event: ArtifactEventRecord): DisplayPayload | null => {
  if (event.type !== "tool_result") return null;
  const payload = event.payload;
  if (!payload || !showsImageCard(payload.toolName, payload.details ?? payload.result) || payload.error)
    return null;
  const candidate =
    payload.details && typeof payload.details === "object"
      ? payload.details
      : payload.result;
  if (!candidate || typeof candidate !== "object") return null;
  const record = candidate as Record<string, unknown>;
  const toolCallId =
    typeof record.toolCallId === "string"
      ? record.toolCallId
      : typeof record.callId === "string"
        ? record.callId
        : typeof payload.toolCallId === "string"
          ? payload.toolCallId
          : undefined;
  const filePaths = Array.isArray(record.filePaths)
    ? record.filePaths.filter(
        (filePath): filePath is string =>
          typeof filePath === "string" && filePath.trim().length > 0,
      )
    : [];
  if (filePaths.length === 0) return null;
  return {
    kind: "media",
    asset: { kind: "image", filePaths },
    createdAt: event.timestamp,
    ...(typeof record.jobId === "string" ? { jobId: record.jobId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(typeof record.madeBy === "string"
      ? { madeBy: record.madeBy }
      : {}),
    ...(typeof record.prompt === "string" ? { prompt: record.prompt } : {}),
    ...(typeof record.aspectRatio === "string"
      ? { aspectRatio: record.aspectRatio }
      : {}),
    presentation: "inline-image",
  };
};

const AGENT_WORK_STALE_MS = 5 * 60_000;

const GENERIC_TASK_DESCRIPTION = /^(task|agent|work|help|do this|follow up)$/i;

const trimmedString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;

const isGenericDescription = (value: string | undefined): boolean =>
  !value || GENERIC_TASK_DESCRIPTION.test(value.trim());

const terminalTaskStatus = (
  type: string,
): "completed" | "error" | "canceled" | null => {
  if (type === "agent-completed") return "completed";
  if (type === "agent-failed") return "error";
  if (type === "agent-canceled") return "canceled";
  return null;
};

const isMobileTaskLifecycleEvent = (type: string): boolean =>
  type === "agent-started" ||
  type === "agent-progress" ||
  terminalTaskStatus(type) !== null;

const AGENT_SECTION_FILE_LIMIT = 8;

const AGENT_SUMMARY_EXCERPT_CAP = 200;

const toAgentSummaryExcerpt = (result: string): string => {
  const inline = result
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const points = [...inline];
  if (points.length <= AGENT_SUMMARY_EXCERPT_CAP) return inline;
  return `${points.slice(0, AGENT_SUMMARY_EXCERPT_CAP).join("").trimEnd()}…`;
};

const agentWorkArtifactId = (agentIds: readonly string[]): string => {
  const first = agentIds.map((id) => id.trim()).find(Boolean);
  return first ? `agent-work:${first}` : "agent-work";
};

const deriveAgentWorkPayload = (
  message: Pick<ArtifactMessageRecord, "toolEvents">,
  settledAtMsById: ReadonlyMap<string, number>,
  nowMs: number,
  filesByAgentId: ReadonlyMap<string, DisplayPayload[]> = new Map(),
  summariesByAgentId: ReadonlyMap<string, string> = new Map(),
): { id: string; payload: MobileAgentWorkPayload } | null => {
  const threadIds: string[] = [];
  const threadIdSet = new Set<string>();
  const descriptions: Record<string, string> = {};

  const descriptionAtMs: Record<string, number> = {};
  const spawnedAtMs: Record<string, number> = {};

  const followUpByAgentId: Record<string, boolean> = {};
  const activationAtMs: Record<string, number> = {};
  let createdAt = 0;

  for (const event of message.toolEvents) {
    if (event.type !== "agent-started") continue;
    const payload = event.payload;
    if (!payload) continue;
    const agentId = trimmedString(payload.agentId);
    if (!agentId) continue;
    if (!threadIdSet.has(agentId)) {
      threadIdSet.add(agentId);
      threadIds.push(agentId);
    }
    const isFollowUp = payload.isFollowUp === true;
    const description = trimmedString(payload.description);
    const followUpLabel = trimmedString(payload.statusText);
    const label = isFollowUp ? followUpLabel || description : description;
    if (label && event.timestamp >= (descriptionAtMs[agentId] ?? -1)) {
      descriptions[agentId] = label;
      descriptionAtMs[agentId] = event.timestamp;
    }
    if (event.timestamp >= (activationAtMs[agentId] ?? -1)) {
      followUpByAgentId[agentId] = isFollowUp;
      activationAtMs[agentId] = event.timestamp;
    }
    if (event.timestamp > (spawnedAtMs[agentId] ?? 0)) {
      spawnedAtMs[agentId] = event.timestamp;
    }

    if (createdAt === 0 || event.timestamp < createdAt) {
      createdAt = event.timestamp;
    }
  }
  if (threadIds.length === 0) return null;

  let completed = 0;
  for (const id of threadIds) {
    const spawnedAt = spawnedAtMs[id] ?? 0;
    const completedAt = settledAtMsById.get(id);
    const isDone =
      (completedAt !== undefined && completedAt >= spawnedAt) ||
      nowMs - spawnedAt > AGENT_WORK_STALE_MS;
    if (isDone) completed += 1;
  }
  const total = threadIds.length;
  const state: "running" | "done" = completed >= total ? "done" : "running";

  const firstDescription = threadIds
    .map((id) => descriptions[id])
    .find((value) => !isGenericDescription(value));

  let title: string;
  let subtitle: string;
  if (total > 1) {
    title =
      state === "running"
        ? tPlural("desktop.agentWork.workingOnTasks", total)
        : firstDescription || t("desktop.agentWork.backgroundWork");
    subtitle =
      state === "running" ? t("desktop.agentWork.progress", { completed, total }) : t("desktop.agentWork.finished");
  } else {
    title = firstDescription || t("desktop.agentWork.backgroundWork");
    subtitle = state === "running" ? t("desktop.agentWork.workingInBackground") : t("desktop.agentWork.finished");
  }

  const agents: MobileAgentWorkFileSection[] = [];
  for (const id of threadIds) {
    const files = filesByAgentId.get(id) ?? [];
    const summary = summariesByAgentId.get(id);

    if (files.length === 0 && !summary) continue;
    agents.push({
      agentId: id,
      title: descriptions[id] || t("desktop.agentWork.task"),
      files,
      ...(summary ? { summary } : {}),
    });
  }

  return {
    id: agentWorkArtifactId(threadIds),
    payload: {
      kind: "agent-work",
      state,
      agentIds: [...threadIds],
      total,
      completed,
      title,
      subtitle,
      ...(total === 1 && followUpByAgentId[threadIds[0]!] === true
        ? { followUp: true }
        : {}),
      createdAt,
      agents,
    },
  };
};

type TaskBuild = {
  id: string;
  title: string;
  status: "running" | "completed" | "error" | "canceled";
  statusText?: string;
  createdAt: number;
  spawnedAt: number;
  completedAt?: number;
};

const deriveMobileTasksForMessage = (
  message: Pick<ArtifactMessageRecord, "toolEvents">,
  tasksById: ReadonlyMap<string, MobileTask>,
): MobileTask[] => {
  const out: MobileTask[] = [];
  const seen = new Set<string>();
  for (const event of message.toolEvents) {
    if (!isMobileTaskLifecycleEvent(event.type)) continue;
    const agentId = trimmedString(event.payload?.agentId);
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    const task = tasksById.get(agentId);
    if (task) out.push(task);
  }
  return out;
};

const TITLE_ARG_KEYS = [
  "path",
  "file_path",
  "pattern",
  "query",
  "url",
  "cmd",
  "command",
  "prompt",
  "title",
  "name",
] as const;

const pickTitleArgs = (args: unknown): Record<string, string> | undefined => {
  if (!args || typeof args !== "object") return undefined;
  const source = args as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of TITLE_ARG_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) {
      out[key] = value.length > 200 ? value.slice(0, 200) : value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export const deriveMobileToolSteps = (
  message: Pick<ArtifactMessageRecord, "toolEvents">,
): MobileToolStep[] => {
  type Build = {
    id: string;
    toolName: string;
    status: "running" | "completed" | "error";
    args?: Record<string, string>;
    resultPreview?: string;
  };
  const order: string[] = [];
  const byId = new Map<string, Build>();
  for (const event of message.toolEvents) {
    const payload = event.payload ?? {};
    const requestId =
      (typeof payload.requestId === "string" && payload.requestId) || event._id;
    if (!requestId) continue;
    if (event.type === "tool_request") {
      const toolName =
        typeof payload.toolName === "string" ? payload.toolName : "";
      if (!toolName) continue;
      if (!byId.has(requestId)) order.push(requestId);
      byId.set(requestId, {
        id: requestId,
        toolName,
        status: "running",
        args: pickTitleArgs(payload.args),
      });
    } else if (event.type === "tool_result") {
      const existing = byId.get(requestId);
      if (!existing) continue;
      existing.status = payload.error ? "error" : "completed";

      if (
        typeof payload.toolName === "string" &&
        [
          "schedule",
          "schedule_add",
          "schedule_list",
          "schedule_update",
          "schedule_remove",
        ].includes(payload.toolName.toLowerCase()) &&
        !payload.error &&
        typeof payload.resultPreview === "string" &&
        payload.resultPreview.trim()
      ) {
        existing.resultPreview = payload.resultPreview.trim();
      }
    }
  }
  const steps: MobileToolStep[] = [];
  for (const id of order) {
    const build = byId.get(id);
    if (!build || build.status === "running") continue;
    steps.push({
      id: build.id,
      toolName: build.toolName,
      status: build.status,
      ...(build.args ? { args: build.args } : {}),
      ...(build.resultPreview ? { resultPreview: build.resultPreview } : {}),
    });
  }
  return steps;
};

const mapArtifactPayloads = (
  event: ArtifactEventRecord,
): MapRouteArtifact[] => {
  if (event.type !== "tool_result") return [];
  const payload = event.payload;
  if (
    !payload ||
    (payload.toolName !== "map" &&
      payload.toolName !== "code" &&
      payload.toolName !== "node_repl") ||
    payload.error
  ) {
    return [];
  }
  const candidates = Array.isArray(payload.maps) ? payload.maps : [payload.map];
  return candidates.filter(isMapRouteArtifact);
};

export const deriveMobileArtifactsForMessage = (
  message: Pick<
    ArtifactMessageRecord,
    "toolEvents" | "payload" | "timestamp" | "type"
  >,
  options?: MobileArtifactOptions,
): MobileSyncArtifact[] => deriveMobileArtifactsForMessages([message], options);

export const deriveMobileArtifactsForMessages = (
  messages: readonly Pick<
    ArtifactMessageRecord,
    "toolEvents" | "payload" | "timestamp" | "type"
  >[],
  options?: MobileArtifactOptions,
): MobileSyncArtifact[] => {
  const artifacts: MobileSyncArtifact[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    collectMobileArtifactsFromEvents(
      message.toolEvents,
      artifacts,
      seen,
      options,
    );
    if (message.type === "assistant_message") {
      for (const filePath of extractLocalFileLinkPaths(
        textFromPayload(message.payload),
      )) {
        pushArtifact(
          artifacts,
          seen,
          payloadFromFilePath(filePath, message.timestamp, options),
        );
      }
    }
  }

  return artifacts.slice(0, ARTIFACT_LIMIT_PER_MESSAGE);
};

const collectMobileArtifactsFromEvents = (
  toolEvents: readonly ArtifactEventRecord[],
  artifacts: MobileSyncArtifact[],
  seen: Set<string>,
  options?: MobileArtifactOptions,
): void => {
  for (const event of toolEvents) {
    const payload = event.payload;
    if (!payload) continue;

    if (event.type === "agent-completed" || isDelegatedToolResult(event)) {
      continue;
    }

    pushArtifact(artifacts, seen, imageGenPayload(event));

    for (const mapArtifact of mapArtifactPayloads(event)) {
      const key = `map:${mapArtifact.markers.map((m) => m.id).join("|")}:${
        mapArtifact.route?.polyline ?? ""
      }`;
      if (!seen.has(key)) {
        seen.add(key);
        artifacts.push(mapArtifact);
      }
    }

    if (
      event.type === "tool_result" &&
      payload.toolName === "html" &&
      !payload.error &&
      typeof payload.filePath === "string"
    ) {
      pushArtifact(
        artifacts,
        seen,
        payloadFromFilePath(payload.filePath, event.timestamp, options),
      );
    }

    const officePreviewRef = payload.officePreviewRef;
    if (
      officePreviewRef &&
      typeof officePreviewRef === "object" &&
      typeof (officePreviewRef as { sessionId?: unknown }).sessionId ===
        "string" &&
      typeof (officePreviewRef as { title?: unknown }).title === "string" &&
      typeof (officePreviewRef as { sourcePath?: unknown }).sourcePath ===
        "string"
    ) {
      pushArtifact(artifacts, seen, {
        kind: "office",
        previewRef: officePreviewRef as Extract<
          DisplayPayload,
          { kind: "office" }
        >["previewRef"],
      });
    }

  }
};

type AgentContextSummary = {
  settledAtMsById: Map<string, number>;
  tasksById: Map<string, MobileTask>;
  filesByAgentId: Map<string, DisplayPayload[]>;
  summaryByAgentId: Map<string, string>;
};

const buildAgentContextSummary = (
  messages: readonly ArtifactMessageRecord[],
  nowMs: number,
  options?: MobileArtifactOptions,
  assistantMessagesByAgentId?: ReadonlyMap<string, readonly string[]>,
  statusTextByAgentId?: ReadonlyMap<string, string>,
): AgentContextSummary => {
  type Candidate = { filePath: string; payload: DisplayPayload };
  const settledAtMsById = new Map<string, number>();
  const builds = new Map<string, TaskBuild>();
  const candidatesByAgent = new Map<string, Map<string, Candidate>>();
  const completedAtByAgent = new Map<string, number>();
  const summaryByAgentId = new Map<string, string>();

  for (const message of messages) {
    for (const event of message.toolEvents) {
      const payload = event.payload;
      if (!payload) continue;
      const agentId = trimmedString(payload.agentId);
      if (!agentId) continue;

      if (event.type === "agent-started") {
        const title = trimmedString(payload.description) || t("desktop.agentWork.backgroundWork");
        const statusText = trimmedString(payload.statusText);
        const existing = builds.get(agentId);
        if (!existing) {
          builds.set(agentId, {
            id: agentId,
            title,
            status: "running",
            ...(statusText ? { statusText } : {}),
            createdAt: event.timestamp,
            spawnedAt: event.timestamp,
          });
        } else {
          if (existing.title === t("desktop.agentWork.backgroundWork") && title !== t("desktop.agentWork.backgroundWork")) {
            existing.title = title;
          }
          existing.status = "running";
          existing.completedAt = undefined;
          if (statusText) existing.statusText = statusText;
          existing.createdAt = Math.min(existing.createdAt, event.timestamp);
          existing.spawnedAt = Math.max(existing.spawnedAt, event.timestamp);
        }
        continue;
      }

      if (event.type === "agent-progress") {
        const statusText = trimmedString(payload.statusText);
        const existing = builds.get(agentId);
        if (existing && existing.status === "running" && statusText) {
          existing.statusText = statusText;
        }
        continue;
      }

      const terminal = terminalTaskStatus(event.type);
      if (!terminal) continue;

      if (event.timestamp > (settledAtMsById.get(agentId) ?? 0)) {
        settledAtMsById.set(agentId, event.timestamp);
      }

      const existing = builds.get(agentId);
      if (!existing) {
        builds.set(agentId, {
          id: agentId,
          title: trimmedString(payload.description) || t("desktop.agentWork.backgroundWork"),
          status: terminal,
          createdAt: event.timestamp,
          spawnedAt: event.timestamp,
          completedAt: event.timestamp,
        });
      } else if (event.timestamp >= existing.spawnedAt) {
        existing.status = terminal;
        existing.completedAt = event.timestamp;
      }

      if (event.type === "agent-completed") {
        const resultText = typeof payload.result === "string" ? payload.result : "";
        if (resultText) {
          let candidates = candidatesByAgent.get(agentId);
          for (const filePath of extractLocalFileLinkPaths(resultText)) {
            if (candidates?.has(filePath)) continue;
            const display = payloadFromFilePath(filePath, event.timestamp, options);
            if (!display) continue;
            if (!candidates) {
              candidates = new Map<string, Candidate>();
              candidatesByAgent.set(agentId, candidates);
            }
            candidates.set(filePath, { filePath, payload: display });
          }
        }
        const prevCompleted = completedAtByAgent.get(agentId);
        if (prevCompleted === undefined || event.timestamp >= prevCompleted) {
          completedAtByAgent.set(agentId, Math.max(prevCompleted ?? 0, event.timestamp));
          const trimmedResult = trimmedString(payload.result);
          if (trimmedResult) summaryByAgentId.set(agentId, toAgentSummaryExcerpt(trimmedResult));
          else summaryByAgentId.delete(agentId);
        }
      }
    }
  }

  const tasksById = new Map<string, MobileTask>();
  for (const build of builds.values()) {
    const status =
      build.status === "running" && nowMs - build.spawnedAt > AGENT_WORK_STALE_MS
        ? "completed"
        : build.status;
    const assistantMessages = assistantMessagesByAgentId?.get(build.id);
    const authoredMessages = assistantMessages ? [...assistantMessages] : [];
    const statusText =
      status === "running"
        ? statusTextByAgentId?.get(build.id) || build.statusText
        : undefined;
    tasksById.set(build.id, {
      id: build.id,
      title: build.title,
      status,
      ...(statusText ? { statusText } : {}),
      createdAt: build.createdAt,
      ...(build.completedAt !== undefined ? { completedAt: build.completedAt } : {}),
      assistantMessages: authoredMessages,
      reasoningSummaries: [...authoredMessages],
    });
  }

  const filesByAgentId = new Map<string, DisplayPayload[]>();
  for (const [agentId, candidates] of candidatesByAgent) {
    const declared: DisplayPayload[] = [];
    const other: DisplayPayload[] = [];
    for (const entry of candidates.values()) {
      if (isDeclaredOutputPath(entry.filePath)) declared.push(entry.payload);
      else other.push(entry.payload);
    }
    const ranked = declared.length >= AGENT_SECTION_FILE_LIMIT
      ? declared.slice(0, AGENT_SECTION_FILE_LIMIT)
      : [...declared, ...other].slice(0, AGENT_SECTION_FILE_LIMIT);
    if (ranked.length > 0) filesByAgentId.set(agentId, ranked);
  }

  return { settledAtMsById, tasksById, filesByAgentId, summaryByAgentId };
};

export const buildMobileSyncMessages = (
  messages: readonly ArtifactMessageRecord[],
  maxMessages: number,
  options?: MobileArtifactOptions,
  assistantMessagesByAgentId?: ReadonlyMap<string, readonly string[]>,
  taskContextMessages: readonly ArtifactMessageRecord[] = messages,
  statusTextByAgentId?: ReadonlyMap<string, string>,
): LocalChatSyncMessageWithArtifacts[] => {
  const rows: LocalChatSyncMessageWithArtifacts[] = [];

  const nowMs = Date.now();
  const { settledAtMsById, tasksById, filesByAgentId, summaryByAgentId } =
    buildAgentContextSummary(
      taskContextMessages,
      nowMs,
      options,
      assistantMessagesByAgentId,
      statusTextByAgentId,
    );

  const fileArtifactsByMessageId = new Map<string, MobileSyncArtifact[]>();
  {
    let turnSegments: ArtifactMessageRecord[] = [];
    const flushTurn = () => {
      if (turnSegments.length === 0) return;
      const visible = turnSegments.filter(
        (segment) => !isUiHiddenChatMessagePayload(segment.payload ?? null),
      );
      const anchor = visible[visible.length - 1];
      if (!anchor || visible.length <= 1) {
        for (const segment of turnSegments) {
          fileArtifactsByMessageId.set(
            segment._id,
            deriveMobileArtifactsForMessage(segment, options),
          );
        }
      } else {
        const turnArtifacts = deriveMobileArtifactsForMessages(
          turnSegments,
          options,
        ).map((artifact) => {
          if (
            artifact.kind !== "media" ||
            artifact.asset.kind !== "image" ||
            artifact.presentation !== "inline-image"
          ) {
            return artifact;
          }
          const sourceSegment = turnSegments.find((segment) =>
            segment.toolEvents.some((event) => {
              const candidate = imageGenPayload(event);
              if (!candidate || candidate.kind !== "media") return false;
              const artifactCallId =
                "toolCallId" in artifact &&
                typeof artifact.toolCallId === "string"
                  ? artifact.toolCallId
                  : undefined;
              const candidateCallId =
                "toolCallId" in candidate &&
                typeof candidate.toolCallId === "string"
                  ? candidate.toolCallId
                  : undefined;
              if (artifactCallId && candidateCallId) {
                return artifactCallId === candidateCallId;
              }
              return (
                candidate.asset.kind === "image" &&
                candidate.asset.filePaths.some(
                  (path) =>
                    artifact.asset.kind === "image" &&
                    artifact.asset.filePaths.includes(path),
                )
              );
            }),
          );

          return {
            ...artifact,
            textOffset:
              sourceSegment === anchor
                ? textFromPayload(anchor.payload).length
                : 0,
            generationState: "completed" as const,
          };
        });
        for (const segment of turnSegments) {
          fileArtifactsByMessageId.set(
            segment._id,
            segment === anchor ? turnArtifacts : [],
          );
        }
      }
      turnSegments = [];
    };
    for (const message of messages) {
      if (message.type === "user_message") {
        flushTurn();
        fileArtifactsByMessageId.set(
          message._id,
          deriveMobileArtifactsForMessage(message, options),
        );
      } else {
        turnSegments.push(message);
      }
    }
    flushTurn();
  }
  for (const message of messages) {
    if (isUiHiddenChatMessagePayload(message.payload ?? null)) continue;
    if (isSilentAssistantChatEvent(message)) continue;
    const role = message.type === "user_message" ? "user" : "assistant";
    if (role !== "user" && role !== "assistant") continue;
    const text = textFromPayload(message.payload);
    const fileArtifacts =
      fileArtifactsByMessageId.get(message._id) ??
      deriveMobileArtifactsForMessage(message, options);
    const agentWork = deriveAgentWorkPayload(
      message,
      settledAtMsById,
      nowMs,
      filesByAgentId,
      summaryByAgentId,
    );

    const tasks = deriveMobileTasksForMessage(message, tasksById);

    const toolSteps =
      role === "assistant" ? deriveMobileToolSteps(message) : [];

    const artifacts: MobileSyncArtifactEntry[] =
      role === "assistant" && agentWork
        ? [...fileArtifacts, agentWork]
        : fileArtifacts;

    if (text || role === "assistant") {
      if (text || artifacts.length > 0 || toolSteps.length > 0) {
        rows.push({
          localMessageId: message._id,
          role,
          text,
          timestamp: message.timestamp,
          sourceMessageId: message._id,
          sourceTimestamp: message.timestamp,
          ...(typeof message.sequence === "number"
            ? { sequence: message.sequence }
            : {}),
          ...(message.requestId ? { requestId: message.requestId } : {}),
          ...(role === "user" && message.deviceId
            ? { deviceId: message.deviceId }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...(toolSteps.length > 0 ? { toolSteps } : {}),

          ...(tasks.length > 0 ? { tasks } : {}),
        });
      }
    } else if (artifacts.length > 0) {
      rows.push({
        localMessageId: `${message._id}:artifacts`,
        role: "assistant",
        text: "",
        timestamp: message.timestamp,
        sourceMessageId: message._id,
        sourceTimestamp: message.timestamp,
        ...(typeof message.sequence === "number"
          ? { sequence: message.sequence }
          : {}),
        ...(message.requestId ? { requestId: message.requestId } : {}),
        artifacts,
      });
    }

    if (role === "user" && agentWork) {
      rows.push({
        localMessageId: `${message._id}:agent`,
        role: "assistant",
        text: "",
        timestamp: message.timestamp,
        sourceMessageId: message._id,
        sourceTimestamp: message.timestamp,
        ...(typeof message.sequence === "number"
          ? { sequence: message.sequence }
          : {}),
        ...(message.requestId ? { requestId: message.requestId } : {}),
        artifacts: [agentWork],

        ...(tasks.length > 0 ? { tasks } : {}),
      });
    }
  }
  return rows.slice(Math.max(0, rows.length - maxMessages));
};

