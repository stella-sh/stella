import type { TSchema } from "@sinclair/typebox";
import type { MediaJob } from "@stella/contracts/backend/media";
import { generatedImageFileName } from "@stella/contracts/generated-image-name";
import {
  MEDIA_GENERATE,
  MEDIA_JOB,
  MEDIA_MODELS_SPEC,
  STELLA_DRIVE_URL_PREFIX,
  mediaModelListing,
  mediaOutputForModel,
  mediaOutputUrls,
  type MediaOutputKind,
  type NativeToolSpec,
} from "@stella/contracts/native-api-tools";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import {
  asNonEmptyString,
  type CloudMediaToolContext,
  type CloudMediaToolResult,
  type GeneratedFile,
  generatedDrivePath,
  openArtifact,
  replyWaitCapMs,
  runCloudMediaJob,
  saveGeneratedFiles,
  throwIfAborted,
} from "./cloud-media-job.js";

const INLINE_LIMIT_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_GENERATE_WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 900;
const DRIVE_OUTPUT_PREFIX = "media";
const NOUN = "Media";
const MAX_DRIVE_REFERENCES = 16;
const OUTPUT_IN_TEXT_MAX_CHARS = 16_000;

export type CloudMediaToolsContext = CloudMediaToolContext & {
  // The orchestrator turn can't outlive this; a longer job is handed to an agent via media_job.
  maxWaitMs?: number;
};

export type CloudMediaFile = { kind: MediaOutputKind; path: string };

export type CloudMediaGenerateDetails = {
  status: string;
  jobId: string;
  model: string;
  files: CloudMediaFile[];
  output?: unknown;
};

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  obj: "model/obj",
  usdz: "model/vnd.usdz+zip",
  fbx: "application/octet-stream",
  zip: "application/zip",
  json: "application/json",
  txt: "text/plain",
  srt: "text/plain",
  vtt: "text/vtt",
};

const contentTypeOf = (extension: string): string =>
  CONTENT_TYPES[extension] ?? "application/octet-stream";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const toolBase = (spec: NativeToolSpec) => ({
  name: spec.name,
  description: spec.description,
  parameters: spec.parameters as unknown as TSchema,
  replay: spec.replay,
  demoted: { searchTerms: spec.searchTerms, namespace: spec.namespace },
});

const capOf = async (context: CloudMediaToolsContext): Promise<number | undefined> => {
  const reply = await replyWaitCapMs(context);
  if (reply === undefined) return context.maxWaitMs;
  return context.maxWaitMs === undefined ? reply : Math.min(context.maxWaitMs, reply);
};

const waitOf = (
  value: unknown,
  fallbackSeconds: number,
  capMs: number | undefined,
): { ms: number; capped: boolean } => {
  const seconds =
    typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.floor(value)))
      : fallbackSeconds;
  // One status check still needs a moment past submission.
  const ms = Math.max(1_000, seconds * 1_000);
  return capMs !== undefined && ms > capMs
    ? { ms: capMs, capped: true }
    : { ms, capped: false };
};

const drivePathOf = (value: string): string | null => {
  if (!value.startsWith(STELLA_DRIVE_URL_PREFIX)) return null;
  const raw = value.slice(STELLA_DRIVE_URL_PREFIX.length).replace(/^\/+/u, "");
  try {
    return decodeURIComponent(raw) || null;
  } catch {
    return raw || null;
  }
};

const collectDriveRefs = (
  value: unknown,
  found: Set<string>,
  depth = 0,
): void => {
  if (depth > 12) return;
  if (typeof value === "string") {
    if (value.startsWith(STELLA_DRIVE_URL_PREFIX)) found.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectDriveRefs(entry, found, depth + 1);
    return;
  }
  if (isRecord(value))
    for (const entry of Object.values(value))
      collectDriveRefs(entry, found, depth + 1);
};

const replaceStrings = (
  value: unknown,
  replace: (text: string) => string,
  depth = 0,
): unknown => {
  if (depth > 12) return value;
  if (typeof value === "string") return replace(value);
  if (Array.isArray(value))
    return value.map((entry) => replaceStrings(entry, replace, depth + 1));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        replaceStrings(entry, replace, depth + 1),
      ]),
    );
  }
  return value;
};

const signDriveRefs = async (
  context: CloudMediaToolContext,
  input: Record<string, unknown>,
): Promise<{
  signed: Record<string, unknown>;
  identity: Record<string, unknown>;
}> => {
  const refs = new Set<string>();
  collectDriveRefs(input, refs);
  if (refs.size === 0) return { signed: input, identity: input };
  if (refs.size > MAX_DRIVE_REFERENCES)
    throw new Error(
      `media_generate takes at most ${MAX_DRIVE_REFERENCES} Drive files.`,
    );
  const urls = new Map<string, string>();
  for (const ref of refs) {
    const path = drivePathOf(ref);
    if (!path) throw new Error(`${ref} is not a Drive path.`);
    const file = (await context.ownerInternal("drive.fileUrl", { path })) as {
      url?: unknown;
    };
    if (typeof file?.url !== "string") throw new Error(`Couldn't open ${ref}.`);
    urls.set(ref, file.url);
  }
  return {
    signed: replaceStrings(input, (text) => urls.get(text) ?? text) as Record<
      string,
      unknown
    >,
    identity: replaceStrings(input, (text) =>
      urls.has(text) ? `drive:${drivePathOf(text)}` : text,
    ) as Record<string, unknown>,
  };
};

const statusText = (status: MediaJob["status"]): string =>
  status === "queued"
    ? "Media generation is queued…"
    : status === "running"
      ? "Generating…"
      : status === "succeeded"
        ? "Saving the output…"
        : "Media generation finished.";

const hasOutputs = (output: unknown): boolean =>
  mediaOutputUrls(output).length > 0 ||
  (typeof output === "string" && output.length > 0) ||
  (isRecord(output) && Object.keys(output).length > 0) ||
  (Array.isArray(output) && output.length > 0);

const promptOf = (
  input: Record<string, unknown> | undefined,
  model: string,
): string =>
  asNonEmptyString(input?.prompt) ?? asNonEmptyString(input?.text) ?? model;

const resultText = (details: CloudMediaGenerateDetails): string => {
  const files = details.files.map((file) => ({
    kind: file.kind,
    path: `${STELLA_DRIVE_URL_PREFIX}${file.path}`,
  }));
  const output = details.output;
  let outputText: string | undefined;
  try {
    outputText = output === undefined ? undefined : JSON.stringify(output);
  } catch {
    outputText = undefined;
  }
  const showOutput =
    outputText !== undefined &&
    (files.length === 0 || outputText.length <= OUTPUT_IN_TEXT_MAX_CHARS);
  return JSON.stringify({
    status: details.status,
    jobId: details.jobId,
    model: details.model,
    files,
    ...(showOutput ? { output } : {}),
  });
};

const materializer =
  (
    context: CloudMediaToolContext,
    toolCallId: string,
    signal: AbortSignal | undefined,
  ) =>
  async (job: MediaJob): Promise<CloudMediaToolResult> => {
    const prompt = promptOf(job.input, job.model);
    const now = context.now ?? Date.now;
    const fetchImpl = context.fetchImpl ?? fetch;
    const outputs = mediaOutputUrls(job.output);
    const prefix = context.driveRoot
      ? `${context.driveRoot}/${DRIVE_OUTPUT_PREFIX}`
      : DRIVE_OUTPUT_PREFIX;
    const files: Array<GeneratedFile & { kind: MediaOutputKind }> = [];
    for (const [index, output] of outputs.entries()) {
      throwIfAborted(signal, NOUN);
      const opened = await openArtifact({
        fetchImpl,
        url: output.url,
        inlineLimitBytes: INLINE_LIMIT_BYTES,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        noun: NOUN,
        ...(signal ? { signal } : {}),
      });
      files.push({
        kind: output.kind,
        path: generatedDrivePath(
          prefix,
          job.jobId,
          index,
          output.extension,
          job.createdAt ?? now(),
        ),
        name: generatedImageFileName({
          prompt,
          index,
          count: outputs.length,
          extension: output.extension,
        }),
        contentType: contentTypeOf(output.extension),
        ...(opened.bytes
          ? { bytes: opened.bytes }
          : { stored: { url: output.url, sizeBytes: opened.sizeBytes } }),
      });
    }
    let saved: CloudMediaFile[] = [];
    if (files.length > 0) {
      const result = await saveGeneratedFiles({
        context,
        source: MEDIA_GENERATE.name,
        toolCallId,
        kind: files[0]!.kind,
        files,
        inlineLimitBytes: INLINE_LIMIT_BYTES,
        noun: NOUN,
        ...(signal ? { signal } : {}),
      });
      const kinds = new Map(files.map((file) => [file.path, file.kind]));
      saved = result.artifacts.map((artifact) => ({
        kind: kinds.get(artifact.path) ?? artifact.kind,
        path: artifact.path,
      }));
    }
    const details: CloudMediaGenerateDetails = {
      status: job.status,
      jobId: job.jobId,
      model: job.model,
      files: saved,
      output: mediaOutputForModel(job.output),
    };
    return { content: [{ type: "text", text: resultText(details) }], details };
  };

const stillRunningText = (capped: boolean, jobId: string): string =>
  capped
    ? `The job is still running (job ${jobId}) and this turn can't wait longer. Don't call media_generate again for it. Start one agent with spawn_agent whose brief says: "Call tools.media_job({ jobId: \"${jobId}\", waitSeconds: 900 }) in code, wait for it to finish, and report back in one line; its files are saved to the user's Drive." Then tell the user in one line that it is still generating and will arrive shortly.`
    : `The job is still running (job ${jobId}). Don't resubmit it: call media_job with this jobId to wait for it.`;

const runningResult = (
  result: CloudMediaToolResult,
  model?: string,
): CloudMediaToolResult => {
  const details = isRecord(result.details) ? result.details : {};
  if (details.status !== "running" || typeof details.jobId !== "string")
    return result;
  const text = result.content.map((block) => block.text).join("\n");
  const running = {
    status: "running",
    jobId: details.jobId,
    ...(model ? { model } : {}),
  };
  return {
    content: [
      { type: "text", text: JSON.stringify({ ...running, next: text }) },
    ],
    details: { ...running, files: [] },
  };
};

export const createCloudMediaTools = (
  context: CloudMediaToolsContext,
): CloudCodeSourceAgentTool[] => [
  {
    ...toolBase(MEDIA_GENERATE),
    label: "Generate media",
    workingText: "Generating media",
    execute: async (toolCallId, params, signal, onUpdate) => {
      const args = params as {
        model?: unknown;
        input?: unknown;
        waitSeconds?: unknown;
      };
      const model = asNonEmptyString(args.model);
      if (!model)
        throw new Error("media_generate needs a model id from media_models.");
      if (!isRecord(args.input))
        throw new Error(
          "media_generate input must be an object: the model's own input.",
        );
      const { signed, identity } = await signDriveRefs(context, args.input);
      const prompt = promptOf(args.input, model);
      const wait = waitOf(
        args.waitSeconds,
        DEFAULT_GENERATE_WAIT_SECONDS,
        await capOf(context),
      );
      return runningResult(
        await runCloudMediaJob({
          context: { ...context, timeoutMs: wait.ms },
          noun: NOUN,
          keyPrefix: "stella-media-generate-v1-",
          keyNamespace: "stella-cloud-media-generate-v1",
          toolCallId,
          prompt,
          request: { model, input: signed },
          requestIdentity: { model, input: identity },
          ...(signal ? { signal } : {}),
          ...(onUpdate ? { onUpdate } : {}),
          statusText,
          hasOutputs,
          materialize: materializer(context, toolCallId, signal),
          stillRunning: (jobId) => stillRunningText(wait.capped, jobId),
        }),
        model,
      );
    },
  },
  {
    ...toolBase(MEDIA_JOB),
    label: "Check media job",
    workingText: "Checking media job",
    execute: async (toolCallId, params, signal, onUpdate) => {
      const args = params as { jobId?: unknown; waitSeconds?: unknown };
      const jobId = asNonEmptyString(args.jobId);
      if (!jobId)
        throw new Error("media_job needs the jobId media_generate returned.");
      const wait = waitOf(args.waitSeconds, 0, await capOf(context));
      return runningResult(
        await runCloudMediaJob({
          context: { ...context, timeoutMs: wait.ms },
          noun: NOUN,
          keyPrefix: "stella-media-job-v1-",
          keyNamespace: "stella-cloud-media-job-v1",
          toolCallId,
          prompt: jobId,
          request: { model: "", input: {} },
          existingJobId: jobId,
          ...(signal ? { signal } : {}),
          ...(onUpdate ? { onUpdate } : {}),
          statusText,
          hasOutputs,
          materialize: materializer(context, toolCallId, signal),
          stillRunning: (id) => stillRunningText(wait.capped, id),
        }),
      );
    },
  },
  {
    ...toolBase(MEDIA_MODELS_SPEC),
    label: "List media models",
    workingText: "Listing media models",
    execute: async (_toolCallId, params) => {
      const models = mediaModelListing((params as { kind?: unknown }).kind);
      return {
        content: [{ type: "text", text: JSON.stringify({ models }) }],
        details: { models },
      };
    },
  },
];
