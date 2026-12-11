import { sleepWithAbort } from "@stella/runtime/kernel/tools/effect-runtime.js";
import type { MediaGenerateAccepted, MediaJob } from "@stella/contracts/backend/media";
import { readBoundedResponseBytes } from "./bounded-body.js";
import { sha256BytesHex, sha256Hex, stableValueMarker } from "./hash.js";
import { RpcError } from "./owner-store/errors.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";
import type { DriveTurnFilesResult } from "./owner-store/domains/drive.js";
import { driveBatchKey } from "@stella/contracts/backend/drive";

export type CloudMediaDriveFile = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
};

export type CloudMediaToolContext = {
  ownerGeneration: string;
  conversationId: string;
  turnId: string;
  ownerInternal: OwnerInternalCall;
  publishFiles: (writerKey: string, files: CloudMediaDriveFile[]) => void | Promise<void>;
  driveRoot?: string;
  downloadLinks?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
};

export type CloudMediaArtifact = {
  kind: "image" | "video";
  index: number;
  path: string;
  mimeType: string;
  sizeBytes: number;
};

export type CloudMediaFailure = {
  status: "failed" | "canceled" | "unknown";
  jobId?: string;
  prompt: string;
  error: { code: string; message: string; reason?: unknown };
  reattached: boolean;
};

export type CloudMediaToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
};

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
const ARTIFACT_GRACE_MS = 60_000;
const INITIAL_POLL_MS = 750;
const MAX_POLL_MS = 5_000;
const SUBMIT_ATTEMPTS = 3;
const CARD_PUBLISH_ATTEMPTS = 3;

/** The files are committed in the drive; only their chat card is still owed. */
export class CardPendingError extends Error {
  constructor(
    readonly saved: { artifacts: CloudMediaArtifact[]; links: Array<{ path: string; url: string }> },
    cause: unknown,
  ) {
    super(`The files were saved, but their card could not be shown: ${(cause as Error)?.message ?? String(cause)}`);
  }
}

/** The drive commit's answer was lost: the files may or may not be saved. */
export class DriveCommitUnknownError extends Error {
  constructor(
    readonly paths: string[],
    cause: unknown,
  ) {
    super((cause as Error)?.message ?? String(cause));
  }
}

export const asNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const abortError = (signal: AbortSignal, noun: string): Error => {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(
    typeof signal.reason === "string" && signal.reason.trim()
      ? signal.reason
      : `${noun} generation was canceled.`,
  );
  error.name = "AbortError";
  return error;
};

export const throwIfAborted = (signal: AbortSignal | undefined, noun: string): void => {
  if (signal?.aborted) throw abortError(signal, noun);
};

export const withTimeout = (timeoutMs: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

export const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
};

export const generatedDrivePath = (
  prefix: string,
  jobId: string,
  index: number,
  extension: string,
  now: number,
): string => `${prefix}/${new Date(now).toISOString().slice(0, 10)}/${jobId}_${index}.${extension}`;

/** The owner store keeps media outputs up to this size; a stored output past it can't exist. */
const STORED_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const STORED_COPY_TIMEOUT_MS = 10 * 60_000;
/** Enough of a file's start to tell its format. */
const SNIFF_HEAD_BYTES = 64;

/** A generated file for the drive: its bytes, or (past the inline limit) its stored output, streamed into the drive. */
export type GeneratedFile = { path: string; name: string; contentType: string } & (
  | { bytes: Uint8Array }
  | { stored: { url: string; sizeBytes: number } }
);

/**
 * A job's stored output: its first bytes to sniff and its size. One that fits
 * inline comes back whole; a larger one is left in storage and streamed
 * straight into the drive when it is saved, never held in memory.
 */
export const openArtifact = async (args: {
  fetchImpl: typeof fetch;
  url: string;
  inlineLimitBytes: number;
  timeoutMs: number;
  noun: string;
  signal?: AbortSignal;
}): Promise<{ head: Uint8Array; sizeBytes: number; bytes: Uint8Array | null }> => {
  const { fetchImpl } = args;
  const response = await fetchImpl(args.url, {
    signal: withTimeout(args.timeoutMs, args.signal),
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`${args.noun} artifact download failed (${response.status}).`);
  const declared = Number(response.headers.get("content-length"));
  const sizeBytes = Number.isSafeInteger(declared) && declared > 0 ? declared : null;
  if (sizeBytes === null || sizeBytes <= args.inlineLimitBytes || !response.body) {
    const bytes = await readBoundedResponseBytes(response, args.inlineLimitBytes);
    return { head: bytes.subarray(0, SNIFF_HEAD_BYTES), sizeBytes: bytes.byteLength, bytes };
  }
  if (sizeBytes > STORED_ARTIFACT_MAX_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new Error(`${args.noun} artifact is too large to save.`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  try {
    while (read < SNIFF_HEAD_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      read += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const head = new Uint8Array(read);
  let offset = 0;
  for (const chunk of chunks) {
    head.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { head: head.subarray(0, SNIFF_HEAD_BYTES), sizeBytes, bytes: null };
};

/** Streams a stored output into a staged drive upload; returns its sha256. */
const copyStoredToStage = async (args: {
  fetchImpl: typeof fetch;
  stored: { url: string; sizeBytes: number };
  uploadUrl: string;
  contentType: string;
  noun: string;
  signal?: AbortSignal;
}): Promise<string> => {
  const { fetchImpl } = args;
  const signal = withTimeout(STORED_COPY_TIMEOUT_MS, args.signal);
  const source = await fetchImpl(args.stored.url, { signal, redirect: "follow" });
  if (!source.ok || !source.body) throw new Error(`${args.noun} artifact download failed (${source.status}).`);
  const digest = new crypto.DigestStream("SHA-256");
  const digestWriter = digest.getWriter();
  const hashing = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      await digestWriter.write(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      await digestWriter.close();
    },
  });
  const fixed = new FixedLengthStream(args.stored.sizeBytes);
  const piping = source.body.pipeThrough(hashing).pipeTo(fixed.writable);
  piping.catch(() => undefined);
  const put = await fetchImpl(args.uploadUrl, {
    method: "PUT",
    body: fixed.readable,
    headers: { "content-type": args.contentType },
    signal,
  });
  if (!put.ok) throw new Error(`Saving the ${args.noun.toLowerCase()} to the drive failed (${put.status}).`);
  await piping;
  return Array.from(new Uint8Array(await digest.digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

export const saveGeneratedFiles = async (args: {
  context: CloudMediaToolContext;
  source: string;
  toolCallId: string;
  kind: CloudMediaArtifact["kind"];
  files: GeneratedFile[];
  inlineLimitBytes: number;
  noun: string;
  signal?: AbortSignal;
}): Promise<{ artifacts: CloudMediaArtifact[]; links: Array<{ path: string; url: string }> }> => {
  const { context } = args;
  const fetchImpl = context.fetchImpl ?? fetch;
  const sizeOf = (file: GeneratedFile): number => ("bytes" in file ? file.bytes.byteLength : file.stored.sizeBytes);
  const staged = args.files.filter((file) => !("bytes" in file) || file.bytes.byteLength > args.inlineLimitBytes);
  const uploads = new Map<string, string>();
  // A staged file's receipt is keyed by its content, so a retry that stages the
  // same bytes again replays the first commit instead of conflicting with it.
  const digests = new Map<string, string>();
  for (const file of staged) if ("bytes" in file) digests.set(file.path, await sha256BytesHex(file.bytes));
  if (staged.length > 0) {
    const stage = (await context.ownerInternal("drive.turnStage", {
      turnId: context.turnId,
      files: staged.map((file) => ({ path: file.path, sizeBytes: sizeOf(file) })),
    })) as {
      uploads: Array<{ path: string; uploadId: string; url: string }>;
      skipped: Array<{ path: string; reason: string }>;
    };
    for (const upload of stage.uploads) {
      const file = staged.find((entry) => entry.path === upload.path);
      if (!file) continue;
      throwIfAborted(args.signal, args.noun);
      if ("bytes" in file) {
        const put = await fetchImpl(upload.url, {
          method: "PUT",
          body: file.bytes,
          headers: { "content-type": file.contentType },
          signal: withTimeout(120_000, args.signal),
        });
        if (!put.ok) throw new Error(`Saving the ${args.noun.toLowerCase()} to the drive failed (${put.status}).`);
      } else {
        digests.set(
          file.path,
          await copyStoredToStage({
            fetchImpl,
            stored: file.stored,
            uploadUrl: upload.url,
            contentType: file.contentType,
            noun: args.noun,
            ...(args.signal ? { signal: args.signal } : {}),
          }),
        );
      }
      uploads.set(file.path, upload.uploadId);
    }
    if (uploads.size === 0 && stage.skipped[0]) throw new Error(stage.skipped[0].reason);
  }
  const report = args.files
    .filter((file) => uploads.has(file.path) || ("bytes" in file && file.bytes.byteLength <= args.inlineLimitBytes))
    .map((file) => ({
      path: file.path,
      name: file.name,
      sizeBytes: sizeOf(file),
      contentType: file.contentType,
      ...(uploads.has(file.path)
        ? { uploadId: uploads.get(file.path), sha256: digests.get(file.path) }
        : { contentBase64: encodeBase64((file as { bytes: Uint8Array }).bytes) }),
    }));
  throwIfAborted(args.signal, args.noun);
  let payload: DriveTurnFilesResult;
  try {
    payload = (await context.ownerInternal("drive.turnFiles", {
      turnId: context.turnId,
      hydratesDrive: false,
      source: args.source,
      batchKey: driveBatchKey(args.toolCallId),
      files: report,
    })) as DriveTurnFilesResult;
  } catch (error) {
    if (error instanceof RpcError && !error.retryable) throw error;
    throw new DriveCommitUnknownError(
      report.map((file) => file.path),
      error,
    );
  }
  const stored = new Set(payload.files.filter((file) => file.stored).map((file) => file.path));
  const artifacts: CloudMediaArtifact[] = [];
  const cardFiles: CloudMediaDriveFile[] = [];
  for (const [index, file] of report.entries()) {
    if (!stored.has(file.path)) continue;
    artifacts.push({ kind: args.kind, index, path: file.path, mimeType: file.contentType, sizeBytes: file.sizeBytes });
    cardFiles.push({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType });
  }
  if (artifacts.length === 0) {
    const reason = asNonEmptyString(payload?.skipped?.[0]?.reason);
    throw new Error(reason ?? `The drive did not accept the generated ${args.noun.toLowerCase()}.`);
  }
  const links: Array<{ path: string; url: string }> = [];
  if (context.downloadLinks) {
    for (const artifact of artifacts) {
      const signed = (await context
        .ownerInternal("drive.fileUrl", { path: artifact.path })
        .catch(() => null)) as { url?: string } | null;
      if (signed?.url) links.push({ path: artifact.path, url: signed.url });
    }
  }
  // The card append is idempotent per writer key; retry it, and if it still
  // fails say "saved, card pending" rather than "not saved".
  let publishError: unknown = null;
  for (let attempt = 0; attempt < CARD_PUBLISH_ATTEMPTS; attempt += 1) {
    try {
      await context.publishFiles(`${args.source}:${args.toolCallId}`, cardFiles);
      publishError = null;
      break;
    } catch (error) {
      publishError = error;
      throwIfAborted(args.signal, args.noun);
    }
  }
  if (publishError !== null) throw new CardPendingError({ artifacts, links }, publishError);
  return { artifacts, links };
};

export const savedFilesText = (
  noun: string,
  saved: { artifacts: CloudMediaArtifact[]; links: Array<{ path: string; url: string }> },
  agent: boolean,
): string => {
  const count = saved.artifacts.length;
  const listed = saved.artifacts.map((artifact) => artifact.path).join(", ");
  const head = `Generated ${count} ${noun.toLowerCase()}${count === 1 ? "" : "s"}: ${listed}.`;
  if (!agent) return head;
  const lines = [
    `${head} ${count === 1 ? "It is" : "They are"} in the user's drive (drive/${saved.artifacts[0]!.path}${count > 1 ? ", …" : ""}) and will be attached to your report automatically.`,
  ];
  if (saved.links.length > 0) {
    lines.push(
      "If you need the bytes in your workspace, download within the hour (the drive copy in your workspace may not be refreshed until your next run):",
      ...saved.links.map((link) => `- ${link.path}: ${link.url}`),
    );
  }
  return lines.join("\n");
};

export const runCloudMediaJob = async (args: {
  context: CloudMediaToolContext;
  noun: string;
  keyPrefix: string;
  keyNamespace: string;
  toolCallId: string;
  prompt: string;
  request: { model: string; input: Record<string, unknown> };
  signal?: AbortSignal;
  onUpdate?: (update: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void;
  statusText: (status: MediaJob["status"]) => string;
  hasOutputs: (output: unknown) => boolean;
  materialize: (job: MediaJob, reattached: boolean) => Promise<CloudMediaToolResult>;
  /**
   * The request's logical identity (drive references by path, not by their
   * hourly signed URL), so a replay of this same call after a signing boundary
   * reattaches to its job instead of conflicting with it.
   */
  requestIdentity?: unknown;
  existingJobId?: string | null;
  stillRunning?: (jobId: string) => string;
}): Promise<CloudMediaToolResult> => {
  const { context, noun, prompt, signal } = args;
  const now = context.now ?? Date.now;
  const sleep =
    context.sleep ?? ((ms: number, s?: AbortSignal) => sleepWithAbort(ms, s, (sig) => abortError(sig, noun)));
  const timeoutMs = context.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const clientRequestKey = `${args.keyPrefix}${await sha256Hex(
    [args.keyNamespace, context.ownerGeneration, context.conversationId, context.turnId, args.toolCallId].join("\0"),
  )}`;
  const requestHash =
    args.requestIdentity !== undefined ? await stableValueMarker(args.requestIdentity) : undefined;
  const deadline = now() + timeoutMs;
  let reattached = false;
  let lastSubmitError = "";

  const failure = (
    status: CloudMediaFailure["status"],
    code: string,
    message: string,
    extra: { jobId?: string; reason?: unknown } = {},
  ): CloudMediaToolResult => {
    const details: CloudMediaFailure = {
      status,
      ...(extra.jobId ? { jobId: extra.jobId } : {}),
      prompt,
      error: { code, message, ...(extra.reason !== undefined ? { reason: extra.reason } : {}) },
      reattached,
    };
    return { content: [{ type: "text", text: message }], details, isError: true };
  };

  /** The honest end of a materialization that kept failing: saved, maybe saved, or not saved. */
  const materializeOutcome = (error: unknown, jobId: string, job: MediaJob): CloudMediaToolResult => {
    if (error instanceof CardPendingError) {
      const paths = error.saved.artifacts.map((artifact) => artifact.path);
      return {
        content: [
          {
            type: "text",
            text: `${noun} generated and saved to the user's drive (${paths.map((path) => `drive/${path}`).join(", ")}), but its card could not be shown in the chat. Tell the user where it is.`,
          },
        ],
        details: {
          status: "succeeded",
          jobId,
          model: job.model,
          prompt,
          drivePaths: paths,
          artifacts: error.saved.artifacts,
          cardPending: true,
          reattached,
        },
      };
    }
    if (error instanceof DriveCommitUnknownError) {
      return failure(
        "unknown",
        "artifact_save_unknown",
        `${noun} completed, but Stella could not confirm whether it was saved. It may already be in the user's drive at ${error.paths.map((path) => `drive/${path}`).join(", ")}.`,
        { jobId, reason: { cause: error.message } },
      );
    }
    return failure(
      "failed",
      "artifact_materialization_failed",
      `${noun} completed but its artifact could not be saved: ${(error as Error).message}`,
      { jobId },
    );
  };

  const lookup = async (lookupArgs: { jobId?: string; clientRequestKey?: string }) =>
    (await context.ownerInternal("media.lookup", lookupArgs)) as MediaJob | null;

  let jobId: string | null = null;
  if (args.existingJobId) {
    const existing = await lookup({ jobId: args.existingJobId });
    if (!existing) return failure("failed", "job_lookup_not_found", `No ${noun.toLowerCase()} job ${args.existingJobId} exists.`);
    jobId = existing.jobId;
    reattached = true;
  }
  try {
    for (let attempt = 0; !jobId && attempt < SUBMIT_ATTEMPTS; attempt += 1) {
      throwIfAborted(signal, noun);
      try {
        const accepted = (await context.ownerInternal("media.generateForTurn", {
          request: { ...args.request, clientRequestKey, ...(requestHash ? { requestHash } : {}) },
          conversationId: context.conversationId,
          turnId: context.turnId,
        })) as MediaGenerateAccepted;
        jobId = accepted.jobId;
        if (accepted.reattached === true) reattached = true;
        break;
      } catch (error) {
        throwIfAborted(signal, noun);
        lastSubmitError = (error as Error).message;
        if (error instanceof RpcError && !error.retryable) {
          return failure("failed", `submission_${error.code.toLowerCase()}`, error.message);
        }
      }
      try {
        const existing = await lookup({ clientRequestKey });
        if (existing) {
          jobId = existing.jobId;
          reattached = true;
          break;
        }
      } catch {
      }
      await sleep(Math.min(250 * 2 ** attempt, 1_000), signal);
    }
    if (!jobId) {
      return failure(
        "unknown",
        "submission_outcome_unknown",
        `Stella could not confirm whether the ${noun.toLowerCase()} request was accepted. It will not submit a duplicate.`,
        lastSubmitError ? { reason: { cause: lastSubmitError } } : {},
      );
    }

    let pollMs = INITIAL_POLL_MS;
    let artifactDeadline: number | null = null;
    let lastJob: MediaJob | null = null;
    let lastMaterializeError: unknown = null;
    while (now() < deadline) {
      throwIfAborted(signal, noun);
      try {
        const value = await lookup({ jobId });
        if (!value) {
          return failure("failed", "job_lookup_not_found", `The ${noun.toLowerCase()} job no longer exists.`, { jobId });
        }
        lastJob = value;
        args.onUpdate?.({
          content: [{ type: "text", text: args.statusText(value.status) }],
          details: { jobId, status: value.status, statusText: args.statusText(value.status) },
        });
        if (value.status === "failed" || value.status === "canceled") {
          return failure(
            value.status,
            asNonEmptyString(value.error?.code)?.toLowerCase() ?? value.status,
            asNonEmptyString(value.error?.message) ?? `${noun} generation ${value.status}.`,
            { jobId, ...(value.error?.details !== undefined ? { reason: value.error.details } : {}) },
          );
        }
        if (value.status === "succeeded") {
          artifactDeadline ??= Math.min(deadline, now() + ARTIFACT_GRACE_MS);
          if (args.hasOutputs(value.output)) {
            try {
              return await args.materialize(value, reattached);
            } catch (error) {
              throwIfAborted(signal, noun);
              lastMaterializeError = error;
              if (now() >= artifactDeadline) return materializeOutcome(error, jobId, value);
            }
          } else if (now() >= artifactDeadline) {
            return failure(
              "failed",
              "artifact_missing",
              `${noun} generation completed without a downloadable artifact.`,
              { jobId },
            );
          }
        }
      } catch {
        throwIfAborted(signal, noun);
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - now())), signal);
      pollMs = Math.min(MAX_POLL_MS, Math.max(INITIAL_POLL_MS, pollMs * 1.5));
    }
    if (lastJob?.status === "succeeded" && lastMaterializeError !== null) {
      return materializeOutcome(lastMaterializeError, jobId, lastJob);
    }
    if (args.stillRunning && lastJob && (lastJob.status === "queued" || lastJob.status === "running")) {
      return {
        content: [{ type: "text", text: args.stillRunning(jobId) }],
        details: { status: "running", jobId, prompt, reattached },
      };
    }
    const timeoutMinutes = Math.max(1, Math.ceil(timeoutMs / 60_000));
    return failure(
      "unknown",
      "terminal_outcome_unknown",
      `${noun} generation still had no durable terminal outcome after ${timeoutMinutes} minute${timeoutMinutes === 1 ? "" : "s"}. Stella did not cancel or resubmit it.`,
      { jobId, ...(lastJob?.error ? { reason: lastJob.error } : {}) },
    );
  } catch (error) {
    if (signal?.aborted) {
      await context.ownerInternal("media.cancelForTurn", { clientRequestKey }).catch(() => undefined);
      throw abortError(signal, noun);
    }
    throw error;
  }
};
