import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { fetchWithInactivity, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import {
  MEDIA_GENERATE,
  MEDIA_JOB,
  MEDIA_MODELS_SPEC,
  mediaHttpError,
  mediaJobDone,
  mediaModelListing,
  mediaOutputForModel,
  mediaOutputUrls,
  STELLA_DRIVE_URL_PREFIX,
  X_TOOL_SPECS,
  xToolOperation,
  xToolOutcome,
  type MediaOperation,
  type NativeApiHttpResult,
  type NativeToolSpec,
  type XApiOperation,
} from "@stella/contracts/native-api-tools";
import { inlineLocalFiles, sendMediaRequest } from "../../cli/media-request.js";
import { SCOPED_FILE_MAX_BYTES, scopedFileAccess, type ScopedFileAccess } from "../identity-file-io.js";
import { sendXApiRequest } from "../../cli/x-api-request.js";
import { sleepWithAbort } from "../effect-runtime.js";
import {
  toolCallIdentity,
  type ToolContext,
  type ToolDefinition,
  type ToolHostOptions,
  type ToolResult,
} from "../types.js";

export type NativeApiToolOptions = Pick<
  ToolHostOptions,
  "requestMedia" | "requestXApi" | "getCloudBackendAuth" | "getStellaSiteAuth" | "mediaOutputDir" | "mediaFileRoots"
> & { stellaDataDir: string };

type MediaJobRecord = {
  jobId: string;
  model?: string;
  status: string;
  output?: unknown;
  error?: { message?: string; code?: string };
};

export type SavedMediaFile = { kind: string; path: string; link?: string };

const DEFAULT_WAIT_SECONDS = 600;
const POLL_START_MS = 1_500;
const POLL_MAX_MS = 5_000;
const SUBMIT_ATTEMPTS = 3;
const MAX_SANDBOX_OUTPUT_BYTES = 512 * 1024 * 1024;

type MediaFileIo = {
  read: (filePath: string) => Promise<Uint8Array>;
  exists: (filePath: string) => Promise<boolean>;
  save: (filePath: string, body: ReadableStream<Uint8Array>) => Promise<void>;
};

const deviceFileIo: MediaFileIo = {
  read: (filePath) => readFile(filePath),
  exists: async (filePath) => {
    try {
      return (await stat(filePath)).size > 0;
    } catch {
      return false;
    }
  },
  save: async (filePath, body) => {
    await mkdir(path.dirname(filePath), { recursive: true });
    const partial = `${filePath}.${randomUUID().slice(0, 8)}.part`;
    await pipeline(Readable.fromWeb(body as import("node:stream/web").ReadableStream), createWriteStream(partial));
    await rename(partial, filePath);
  },
};

const readBounded = async (body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error(`The media output is larger than ${maxBytes} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
};

const scopedFileIo = (access: ScopedFileAccess): MediaFileIo => ({
  read: async (filePath) => (await access.read(filePath, { maxBytes: SCOPED_FILE_MAX_BYTES })).bytes,
  exists: (filePath) => access.exists(filePath),
  save: async (filePath, body) => {
    await access.write(filePath, await readBounded(body, MAX_SANDBOX_OUTPUT_BYTES));
  },
});

const mediaFileIo = (context: ToolContext): MediaFileIo => {
  if (context.executionHost !== "sandbox" && !context.toolProcessIdentity) return deviceFileIo;
  const access = scopedFileAccess(context);
  if (!access) throw new Error("Media files need the task's workspace, which this run does not have.");
  return scopedFileIo(access);
};

const signedOut = (what: string): NativeApiHttpResult => ({
  status: 401,
  body: { error: `Sign in to Stella to use ${what}.`, code: "auth_required" },
});

export const mediaTransport =
  (options: NativeApiToolOptions) =>
  async (operation: MediaOperation, signal?: AbortSignal): Promise<NativeApiHttpResult> => {
    if (options.requestMedia) return await options.requestMedia(operation, signal);
    const auth = options.getCloudBackendAuth?.();
    return auth ? await sendMediaRequest(auth, operation, signal) : signedOut("media generation");
  };

const xTransport =
  (options: NativeApiToolOptions) =>
  async (operation: XApiOperation, signal?: AbortSignal): Promise<NativeApiHttpResult> => {
    if (options.requestXApi) return await options.requestXApi(operation, signal);
    const auth = options.getStellaSiteAuth?.() ?? options.getCloudBackendAuth?.();
    return auth ? await sendXApiRequest(auth, operation, signal) : signedOut("X");
  };

const driveRootOf = (options: NativeApiToolOptions): string =>
  options.mediaFileRoots?.drive ?? path.join(options.stellaDataDir, "drive");

const outputDirOf = (options: NativeApiToolOptions): string =>
  options.mediaOutputDir ?? path.join(options.stellaDataDir, "media", "outputs");

const driveFileUrls = (value: unknown, driveRoot: string): unknown => {
  if (typeof value === "string" && value.startsWith(STELLA_DRIVE_URL_PREFIX)) {
    const relative = decodeURIComponent(value.slice(STELLA_DRIVE_URL_PREFIX.length));
    const resolved = path.resolve(driveRoot, relative);
    if (resolved !== driveRoot && !resolved.startsWith(`${driveRoot}${path.sep}`)) {
      throw new Error(`${value} is outside the user's Drive.`);
    }
    return pathToFileURL(resolved).href;
  }
  if (Array.isArray(value)) return value.map((entry) => driveFileUrls(entry, driveRoot));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, driveFileUrls(entry, driveRoot)]));
  }
  return value;
};

const idempotencyKey = (context: ToolContext): string =>
  createHash("sha256")
    .update(["media", context.conversationId, context.agentId ?? "", toolCallIdentity(context)].join("\0"))
    .digest("hex")
    .slice(0, 48);

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("Media generation was canceled.");

const readJob = async (
  send: ReturnType<typeof mediaTransport>,
  jobId: string,
  signal?: AbortSignal,
): Promise<MediaJobRecord> => {
  const result = await send({ op: "job", jobId }, signal);
  if (result.status < 200 || result.status >= 300) throw new Error(mediaHttpError(result));
  return result.body as MediaJobRecord;
};

const waitForJob = async (
  send: ReturnType<typeof mediaTransport>,
  jobId: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<MediaJobRecord> => {
  const deadline = Date.now() + waitMs;
  let pollMs = POLL_START_MS;
  for (;;) {
    const job = await readJob(send, jobId, signal);
    if (mediaJobDone(job.status) || Date.now() >= deadline) return job;
    await sleepWithAbort(Math.min(pollMs, Math.max(250, deadline - Date.now())), signal, abortError);
    pollMs = Math.min(POLL_MAX_MS, pollMs * 1.5);
  }
};

const linkFor = (filePath: string, driveRoot: string): string | undefined =>
  filePath.startsWith(`${driveRoot}${path.sep}`)
    ? `${STELLA_DRIVE_URL_PREFIX}${path.relative(driveRoot, filePath).split(path.sep).map(encodeURIComponent).join("/")}`
    : undefined;

export const saveMediaOutputs = async (
  options: NativeApiToolOptions,
  job: MediaJobRecord,
  io: MediaFileIo,
  signal?: AbortSignal,
): Promise<SavedMediaFile[]> => {
  const urls = mediaOutputUrls(job.output);
  if (urls.length === 0) return [];
  const directory = outputDirOf(options);
  const driveRoot = driveRootOf(options);
  const files: SavedMediaFile[] = [];
  for (const [index, item] of urls.entries()) {
    const filePath = path.join(directory, `${job.jobId}${urls.length > 1 ? `_${index}` : ""}.${item.extension}`);
    if (!(await io.exists(filePath))) {
      const response = await fetchWithInactivity(fetch, item.url, signal ? { signal } : {}, {
        label: "Downloading media output",
        idleMs: REQUEST_BUDGET_MS.transferIdle,
      });
      if (!response.ok || !response.body) throw new Error(`Downloading the output failed (${response.status}).`);
      await io.save(filePath, response.body);
    }
    const link = linkFor(filePath, driveRoot);
    files.push({ kind: item.kind, path: filePath, ...(link ? { link } : {}) });
  }
  return files;
};

export type MediaJobOutcome =
  | { status: "succeeded"; jobId: string; model?: string; files: SavedMediaFile[]; output: unknown }
  | { status: "running"; jobId: string; model?: string; problem?: string }
  | { status: "failed"; jobId?: string; error: string };

const failedJob = (job: MediaJobRecord): MediaJobOutcome => ({
  status: "failed",
  jobId: job.jobId,
  error: `Media generation ${job.status === "canceled" ? "was canceled" : "failed"}: ${job.error?.message || "unknown error"}${job.error?.code ? ` (${job.error.code})` : ""}`,
});

const settle = async (
  options: NativeApiToolOptions,
  job: MediaJobRecord,
  io: MediaFileIo,
  signal?: AbortSignal,
): Promise<MediaJobOutcome> => {
  if (job.status === "succeeded") {
    return {
      status: "succeeded",
      jobId: job.jobId,
      ...(job.model ? { model: job.model } : {}),
      files: await saveMediaOutputs(options, job, io, signal),
      output: mediaOutputForModel(job.output),
    };
  }
  if (mediaJobDone(job.status)) return failedJob(job);
  return { status: "running", jobId: job.jobId, ...(job.model ? { model: job.model } : {}) };
};

const settleKnownJob = async (
  options: NativeApiToolOptions,
  jobId: string,
  waitMs: number,
  io: MediaFileIo,
  signal?: AbortSignal,
): Promise<MediaJobOutcome> => {
  try {
    return await settle(options, await waitForJob(mediaTransport(options), jobId, waitMs, signal), io, signal);
  } catch (error) {
    return { status: "running", jobId, problem: (error as Error).message };
  }
};

const retriableSubmit = (result: NativeApiHttpResult): boolean =>
  result.status === 502 || result.status === 503 || result.status === 504;

const submitOnce = async (
  send: ReturnType<typeof mediaTransport>,
  operation: MediaOperation,
  signal?: AbortSignal,
): Promise<NativeApiHttpResult> => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt += 1) {
    try {
      const result = await send(operation, signal);
      if (!retriableSubmit(result) || attempt === SUBMIT_ATTEMPTS) return result;
    } catch (error) {
      if (signal?.aborted || attempt === SUBMIT_ATTEMPTS) throw error;
      lastError = error;
    }
    await sleepWithAbort(attempt * 1_000, signal, abortError);
  }
  throw lastError instanceof Error ? lastError : new Error("Submitting the media job failed.");
};

export const runMediaJob = async (
  options: NativeApiToolOptions,
  request: { model: string; input: unknown },
  context: ToolContext,
  waitSeconds: number,
  signal?: AbortSignal,
): Promise<MediaJobOutcome> => {
  const io = mediaFileIo(context);
  const input = await inlineLocalFiles(driveFileUrls(request.input, driveRootOf(options)), io.read);
  const accepted = await submitOnce(
    mediaTransport(options),
    { op: "generate", request: JSON.stringify({ model: request.model, input }), idempotencyKey: idempotencyKey(context) },
    signal,
  );
  if (accepted.status < 200 || accepted.status >= 300) return { status: "failed", error: mediaHttpError(accepted) };
  const jobId = (accepted.body as { jobId?: unknown } | null)?.jobId;
  if (typeof jobId !== "string" || !jobId) return { status: "failed", error: "Stella's media service returned no job id." };
  return await settleKnownJob(options, jobId, waitSeconds * 1_000, io, signal);
};

const waitSecondsOf = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(900, Math.floor(value))) : fallback;

const outcomeResult = (outcome: MediaJobOutcome): ToolResult => {
  if (outcome.status === "failed") {
    return { error: outcome.error, details: { status: "failed", ...(outcome.jobId ? { jobId: outcome.jobId } : {}) } };
  }
  if (outcome.status === "running") {
    const check = `tools.media_job({ jobId: "${outcome.jobId}" })`;
    const result = {
      ...outcome,
      next: outcome.problem
        ? `The job was accepted, but checking it failed. Check it with ${check}; never resubmit it.`
        : `Still running. Check it later with ${check}; never resubmit it.`,
    };
    return { result, details: result };
  }
  const filePaths = outcome.files.filter((file) => file.kind === "image").map((file) => file.path);
  return { result: outcome, details: { ...outcome, ...(filePaths.length > 0 ? { filePaths } : {}) } };
};
const nativeTool = (spec: NativeToolSpec, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name: spec.name,
  description: spec.description,
  parameters: spec.parameters,
  replay: spec.replay,
  demoted: { searchTerms: spec.searchTerms, namespace: spec.namespace },
  execute,
});

export const createMediaJobTools = (options: NativeApiToolOptions): ToolDefinition[] => [
  nativeTool(MEDIA_GENERATE, async (args, context, extras) => {
    const model = typeof args.model === "string" ? args.model.trim() : "";
    if (!model) return { error: "media_generate needs a model id from media_models." };
    if (!args.input || typeof args.input !== "object" || Array.isArray(args.input)) {
      return { error: "media_generate needs input: the model's own input object." };
    }
    try {
      return outcomeResult(
        await runMediaJob(
          options,
          { model, input: args.input },
          context,
          waitSecondsOf(args.waitSeconds, DEFAULT_WAIT_SECONDS),
          extras?.signal,
        ),
      );
    } catch (error) {
      return { error: (error as Error).message };
    }
  }),
  nativeTool(MEDIA_JOB, async (args, context, extras) => {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) return { error: "media_job needs a jobId." };
    try {
      const io = mediaFileIo(context);
      const job = await waitForJob(mediaTransport(options), jobId, waitSecondsOf(args.waitSeconds, 0) * 1_000, extras?.signal);
      return outcomeResult(await settle(options, job, io, extras?.signal));
    } catch (error) {
      return { error: (error as Error).message };
    }
  }),
  nativeTool(MEDIA_MODELS_SPEC, async (args, _context, extras) => {
    const kind = typeof args.kind === "string" ? args.kind : undefined;
    const listed = await mediaTransport(options)({ op: "models" }, extras?.signal).catch(() => null);
    const data = (listed?.body as { data?: unknown } | null)?.data;
    const models = Array.isArray(data)
      ? (data as Array<{ kind?: unknown }>).filter((model) => !kind || model.kind === kind)
      : mediaModelListing(kind);
    return { result: { models } };
  }),
];

export const createXTools = (options: NativeApiToolOptions): ToolDefinition[] =>
  X_TOOL_SPECS.map((spec) =>
    nativeTool(spec, async (args, _context, extras) => {
      const built = xToolOperation(spec.name, args);
      if ("error" in built) return { error: built.error };
      try {
        const outcome = xToolOutcome(spec.name, await xTransport(options)(built.operation, extras?.signal));
        return "error" in outcome ? { error: outcome.error } : { result: outcome.result };
      } catch (error) {
        return { error: (error as Error).message };
      }
    }),
  );