import { useCallback, useEffect, useState } from "react";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { backendClient } from "@/platform/backend/backend-client";
import { imageGenerationRetryable } from "@/app/media/media-error-copy";
import {
  markMediaJobMaterialized,
  publishMaterializedMediaPayload,
  useMaterializedMediaPayload,
} from "@/app/media/media-materializer-state";
import { extractOutput, saveOutputToStella } from "@/app/media/media-output";
import { mediaModel } from "@stella/contracts/media-models";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import {
  InlineGeneratedImageCardFrame,
  requestedSizeFromInput,
  type InlineGeneratedImageCardProps,
  type InlineGeneratedImagePayload,
  type MediaJobLookup,
} from "@/chat/cards/InlineGeneratedImageCard";

const normalizeNumImages = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.floor(value);
  return rounded >= 1 ? Math.min(rounded, 4) : null;
};

const numImagesFromJobRequest = (
  input: Record<string, unknown> | undefined,
): number | null => normalizeNumImages(input?.num_images);

const mediaPayloadFromJob = async (
  job: Exclude<MediaJobLookup, null>,
): Promise<InlineGeneratedImagePayload | null> => {
  if (job.output === undefined) return null;
  // `media.job` keeps the week-long links signed when the job finished: sign them
  // now, so an older image still downloads on a computer that never saved it.
  const fresh = await backendClient
    .call("media.links", { jobId: job.jobId })
    .catch(() => null);
  const extracted = extractOutput(
    fresh?.status === "succeeded" && fresh.output !== undefined
      ? fresh.output
      : job.output,
  );
  if (extracted.kind === "unknown") return null;
  const saved = await saveOutputToStella(extracted, job.jobId);
  switch (saved.kind) {
    case "image": {
      const filePaths = saved.localPaths?.filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      );
      if (!filePaths || filePaths.length === 0) return null;
      return {
        kind: "media",
        asset: { kind: "image", filePaths },
        jobId: job.jobId,
        madeBy: mediaModel(job.model)?.name ?? job.model,
        ...(typeof job.input.prompt === "string"
          ? { prompt: job.input.prompt }
          : {}),
        ...(requestedSizeFromInput(job.input)
          ? { requestedSize: requestedSizeFromInput(job.input)! }
          : {}),
        ...(numImagesFromJobRequest(job.input)
          ? { numImages: numImagesFromJobRequest(job.input)! }
          : {}),
        createdAt: job.completedAt ?? job.updatedAt,
      };
    }
    default:
      return null;
  }
};

export function InlineGeneratedImageCardWithJob({
  payload,
  imageIndex = 0,
  materializeJob = true,
  layout = "single",
  sharedStripPending = false,
}: InlineGeneratedImageCardProps) {
  // A failed generation can be run again from the card: the same model and request as a new job, which the card
  // then follows (and which, like any job, is charged only if it succeeds).
  const [retryJobId, setRetryJobId] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const jobId = retryJobId ?? payload.jobId;
  const materializedPayload = useMaterializedMediaPayload(jobId);
  const hasResolvedAssets =
    payload.asset.kind === "image" && payload.asset.filePaths.length > 0;
  const job: MediaJobLookup | undefined = useBackendView(
    "media.job",
    jobId &&
      materializeJob &&
      !materializedPayload &&
      !hasResolvedAssets
      ? { jobId }
      : "skip",
  ).value;
  const failed = job?.status === "failed" || job?.status === "canceled";
  const retry = useCallback(() => {
    if (!job || retrying) return;
    setRetrying(true);
    void backendClient
      .call("media.generate", { model: job.model, input: job.input })
      .then((accepted) => setRetryJobId(accepted.jobId))
      .catch((error: unknown) => console.warn("[media] retry failed:", error))
      .finally(() => setRetrying(false));
  }, [job, retrying]);

  useEffect(() => {
    if (!materializeJob) return;
    if (!job || job.status !== "succeeded" || !job.output) return;
    let cancelled = false;
    void (async () => {
      const completedPayload = await mediaPayloadFromJob(job);
      if (cancelled || !completedPayload) return;
      if (publishMaterializedMediaPayload(completedPayload)) {
        openDisplayPayloadTab(completedPayload, {
          activate: false,
        });
      }
      markMediaJobMaterialized(job.jobId);
    })();
    return () => {
      cancelled = true;
    };
  }, [job, materializeJob]);

  return (
    <InlineGeneratedImageCardFrame
      payload={payload}
      imageIndex={imageIndex}
      materializeJob={materializeJob}
      layout={layout}
      sharedStripPending={sharedStripPending}
      job={job}
      materializedPayload={materializedPayload}
      {...(failed && materializeJob && imageGenerationRetryable(job?.error) ? { onRetry: retry, retrying } : {})}
    />
  );
}
