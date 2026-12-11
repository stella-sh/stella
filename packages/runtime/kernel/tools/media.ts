import type {
  ToolContext,
  ToolHandler,
  ToolHandlerExtras,
  ToolResult,
} from "./types.js";
import {
  submitAndWaitForManagedImageJob,
  type ManagedImageJobOptions,
} from "./managed-image-job.js";
import { validateImageDataUri } from "./image-reference-policy.js";
import {
  MAX_MANAGED_IMAGE_REQUEST_BYTES,
  MAX_MANAGED_IMAGE_REFERENCE_ITEMS,
  prepareManagedImageReferences,
} from "./managed-image-references.js";
import { runLocalImageGeneration } from "./local-image-generation.js";
import { pruneImageOperationLedger } from "./image-operation-store.js";
import { stellaImageRequest } from "@stella/contracts/media-models";
import { MEDIA_IMAGE_TOOL } from "@stella/contracts/native-api-tools";
import { runMediaJob, type NativeApiToolOptions } from "./defs/native-api.js";
import { isStandInActive, standInRefusedMessage } from "@stella/contracts/stand-in";

type MediaToolOptions = {
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
  native?: NativeApiToolOptions;
  managedImageJob?: Partial<
    Pick<
      ManagedImageJobOptions,
      | "fetchImpl"
      | "now"
      | "sleep"
      | "timeoutMs"
      | "initialPollMs"
      | "maxPollMs"
      | "artifactGraceMs"
      | "artifactDownloadTimeoutMs"
    >
  >;
};

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const HTTP_URL_RE = /^https?:\/\//i;

const collectStringList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const trimmed = asNonEmptyString(entry);
    if (trimmed) out.push(trimmed);
  }
  return out;
};

const PRUNE_INTERVAL_MS = 10 * 60_000;
const lastPrunedByDir = new Map<string, number>();

const createImageGenHandler =
  (options: MediaToolOptions): ToolHandler =>
  async (
    args: Record<string, unknown>,
    context: ToolContext,
    extras?: ToolHandlerExtras,
  ): Promise<ToolResult> => {
    if (isStandInActive(process.env)) {
      return {
        error: standInRefusedMessage("image generation"),
        details: { status: "failed", error: { code: "stand_in_copy" } },
      };
    }
    const prompt = asNonEmptyString(args.prompt);
    if (!prompt) {
      return { error: "prompt is required." };
    }
    const operationDataDir = context.stellaDataDir ?? context.stellaAppDir;
    if (operationDataDir) {
      const nowMs = Date.now();
      const lastPruned = lastPrunedByDir.get(operationDataDir) ?? 0;
      if (nowMs - lastPruned >= PRUNE_INTERVAL_MS) {
        lastPrunedByDir.set(operationDataDir, nowMs);
        try {
          pruneImageOperationLedger({
            stellaDataDir: operationDataDir,
            limit: 50,
          });
        } catch {
        }
      }
    }

    const aspectRatio =
      asNonEmptyString(args.aspectRatio) ?? asNonEmptyString(args.aspect_ratio);
    const quality = asNonEmptyString(args.quality);
    const outputFormat = asNonEmptyString(args.output_format);
    const numImages =
      typeof args.num_images === "number" && Number.isFinite(args.num_images)
        ? Math.max(1, Math.min(Math.floor(args.num_images), 4))
        : null;
    let size: { width: number; height: number } | null = null;

    const sizeArg = args.size as
      { width?: unknown; height?: unknown } | undefined;
    if (sizeArg && typeof sizeArg === "object") {
      const width =
        typeof sizeArg.width === "number" ? Math.floor(sizeArg.width) : NaN;
      const height =
        typeof sizeArg.height === "number" ? Math.floor(sizeArg.height) : NaN;
      if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width < 1 ||
        height < 1
      ) {
        return {
          error: "media_image size requires positive integer width and height.",
        };
      }
      const maxEdge = Math.max(width, height);
      const minEdge = Math.min(width, height);
      const pixelArea = width * height;
      if (maxEdge > 3840) {
        return {
          error: `media_image size max edge ${maxEdge} exceeds 3840.`,
        };
      }
      if (pixelArea < 655_360 || pixelArea > 8_294_400) {
        return {
          error: `media_image size pixel area ${pixelArea} is outside 655,360–8,294,400.`,
        };
      }
      if (maxEdge > minEdge * 3) {
        return {
          error: `media_image size aspect ratio ${maxEdge}:${minEdge} is steeper than 3:1.`,
        };
      }
      size = { width, height };
    }

    const referencePaths = collectStringList(args.referenceImagePaths);
    const referenceUrlsRaw = collectStringList(args.referenceImageUrls);
    if (
      referencePaths.length + referenceUrlsRaw.length >
      MAX_MANAGED_IMAGE_REFERENCE_ITEMS
    ) {
      return {
        error: `media_image accepts at most ${MAX_MANAGED_IMAGE_REFERENCE_ITEMS} reference images.`,
        details: {
          status: "failed",
          error: { code: "managed_reference_count_exceeded" },
        },
      };
    }
    const referenceUrls: string[] = [];
    for (const url of referenceUrlsRaw) {
      if (!HTTP_URL_RE.test(url) && !url.startsWith("data:")) {
        return {
          error: `referenceImageUrls entry is not a valid http(s)/data URL: ${url}`,
        };
      }
      if (url.startsWith("data:")) {
        try {
          await validateImageDataUri(url);
        } catch (error) {
          return {
            error: `invalid referenceImageUrls data URI: ${(error as Error).message}`,
          };
        }
      }
      referenceUrls.push(url);
    }
    const local = await runLocalImageGeneration({
      args,
      context,
      extras,
      prompt,
      aspectRatio,
      referenceImageUrls: referenceUrls,
      referenceImagePaths: referencePaths,
    });
    if (local) return local;

    const hasInlineReferenceBytes = referenceUrls.some((url) =>
      /^data:image\//i.test(url),
    );
    if (
      (referencePaths.length > 0 || hasInlineReferenceBytes) &&
      args.allowManagedReferenceUpload !== true
    ) {
      return {
        error:
          "Using local or inline reference image bytes with Stella managed generation requires allowManagedReferenceUpload=true for this call. The bytes are uploaded encrypted for the managed request and deleted after submission settles.",
        details: {
          status: "failed",
          error: { code: "managed_reference_consent_required" },
        },
      };
    }

    let imageUrls: string[];
    try {
      imageUrls = await prepareManagedImageReferences({
        paths: referencePaths,
        urls: referenceUrls,
        context,
      });
    } catch (error) {
      return {
        error: `media_image failed to prepare managed reference image: ${(error as Error).message}`,
        details: {
          status: "failed",
          error: { code: "managed_reference_envelope_exceeded" },
        },
      };
    }

    const backendAuth = options.getCloudBackendAuth?.() ?? null;
    const requestBody = stellaImageRequest({
      prompt,
      aspectRatio,
      size,
      quality,
      numImages,
      outputFormat,
      imageUrls,
    });
    if (!backendAuth && options.native?.requestMedia) {
      const outcome = await runMediaJob(options.native, requestBody, context, 15 * 60, extras?.signal);
      if (outcome.status !== "succeeded") {
        const error =
          outcome.status === "failed"
            ? outcome.error
            : `The image job ${outcome.jobId} was accepted${outcome.problem ? ` but checking it failed (${outcome.problem})` : " and is still running"}; check it with tools.media_job({ jobId: "${outcome.jobId}" }), never resubmit it.`;
        return { error, details: { status: outcome.status, ...(outcome.jobId ? { jobId: outcome.jobId } : {}) } };
      }
      const filePaths = outcome.files.filter((file) => file.kind === "image").map((file) => file.path);
      const links = outcome.files.flatMap((file) => (file.link ? [file.link] : []));
      return {
        result: `Generated ${filePaths.length} image${filePaths.length === 1 ? "" : "s"}: ${(links.length > 0 ? links : filePaths).join(", ")}.`,
        details: {
          jobId: outcome.jobId,
          model: outcome.model,
          prompt,
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(size ? { requestedSize: size } : {}),
          status: "succeeded",
          filePaths,
          ...(links.length > 0 ? { links } : {}),
        },
      };
    }
    if (!backendAuth) {
      return {
        error: "media_image requires Stella sign-in. Open Stella and finish signing in, then retry.",
      };
    }

    if (
      Buffer.byteLength(JSON.stringify(requestBody), "utf8") >
      MAX_MANAGED_IMAGE_REQUEST_BYTES
    ) {
      return {
        error: `media_image managed request exceeds the ${MAX_MANAGED_IMAGE_REQUEST_BYTES} byte ingress limit.`,
        details: {
          status: "failed",
          error: { code: "managed_request_envelope_exceeded" },
        },
      };
    }

    const terminal = await submitAndWaitForManagedImageJob({
      baseUrl: backendAuth.baseUrl,
      authToken: backendAuth.authToken,
      requestBody,
      context,
      extras,
      ...options.managedImageJob,
    });
    if (!terminal.ok) {
      const details = {
        ...(terminal.jobId ? { jobId: terminal.jobId } : {}),
        status: terminal.status,
        error: {
          code: terminal.code,
          message: terminal.message,
          ...(terminal.reason !== undefined ? { reason: terminal.reason } : {}),
        },
        reattached: terminal.reattached,
      };
      return { error: terminal.message, details };
    }

    const details = {
      jobId: terminal.job.jobId,
      model: terminal.job.model,
      prompt,
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(size ? { requestedSize: size } : {}),
      ...(numImages ? { numImages } : {}),
      status: "succeeded",
      filePaths: terminal.filePaths,
      artifacts: terminal.artifacts,
      reattached: terminal.reattached,
      ...(typeof terminal.job.completedAt === "number"
        ? { completedAt: terminal.job.completedAt }
        : {}),
    };
    return {
      result: `Generated ${terminal.filePaths.length} image${terminal.filePaths.length === 1 ? "" : "s"}: ${terminal.filePaths.join(", ")}.`,
      details,
    };
  };

export const createMediaToolHandlers = (
  options: MediaToolOptions,
): Record<string, ToolHandler> => ({
  [MEDIA_IMAGE_TOOL]: createImageGenHandler(options),
});
