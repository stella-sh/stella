import { useEffect, useMemo, useRef } from "react"
import { useBackendView } from "@/platform/backend/use-backend-view"
import type { MediaJob } from "@stella/contracts/backend/media"
import { storedMediaModel } from "@stella/contracts/media-models"
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state"
import type {
  DisplayPayload,
  DisplayTabPayload,
  MediaAsset,
} from "@stella/contracts/desktop/display-payload"
import {
  extractOutput,
  saveOutputToStella,
  type OutputMedia,
} from "./media-output"
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload"
import { deviceFilesCurrent, deviceFilesGeneration } from "@/features/workspace-display/device-files-generation"
import { notify } from "@/features/notifications/notification-store"
import { imageGenerationFailureKey } from "./media-error-copy"
import { useT } from "@/shared/i18n"
import {
  capInMemory,
  failedNotifiedJobs,
  markMediaJobMaterialized,
  materializedJobs,
  persistFailedNotifiedJobs,
  publishMaterializedMediaPayload,
} from "./media-materializer-state"

export {
  markMediaJobMaterialized,
  publishMaterializedMediaPayload,
  useMaterializedMediaPayload,
  useMaterializedMediaPayloadSnapshot,
} from "./media-materializer-state"

const toMediaAsset = (output: OutputMedia): MediaAsset | null => {
  switch (output.kind) {
    case "image": {
      const filePaths = output.localPaths?.filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      )
      if (!filePaths || filePaths.length === 0) return null
      return { kind: "image", filePaths }
    }
    case "video":
      if (!output.localPath) return null
      return { kind: "video", filePath: output.localPath }
    case "audio":
      if (!output.localPath) return null
      return { kind: "audio", filePath: output.localPath }
    case "download":
      if (!output.localPath) return null
      if (/\.(glb|gltf|obj|stl)$/i.test(output.localPath)) {
        return { kind: "model3d", filePath: output.localPath, label: output.label }
      }
      return {
        kind: "download",
        filePath: output.localPath,
        label: output.label,
      }
    case "text":
      return { kind: "text", text: output.text }
    case "unknown":
      return null
  }
}

type UseMediaMaterializerOptions = {
  onMaterialized: (payload: DisplayTabPayload) => void
}

export const useMediaMaterializer = ({
  onMaterialized,
}: UseMediaMaterializerOptions): void => {
  const t = useT()
  const { hasConnectedAccount } = useAuthSessionState()

  const bootSince = useMemo(() => Date.now() - 10 * 60 * 1000, [])

  const onPayloadRef = useRef(onMaterialized)
  onPayloadRef.current = onMaterialized

  const inFlightRef = useRef<Set<string>>(new Set())

  const jobs: MediaJob[] | undefined = useBackendView(
    "media.jobs",
    hasConnectedAccount
      ? { since: bootSince, status: "succeeded", limit: 50 }
      : "skip",
  ).value

  const failedJobs: MediaJob[] | undefined = useBackendView(
    "media.jobs",
    hasConnectedAccount ? { since: bootSince, status: "failed", limit: 50 } : "skip",
  ).value

  useEffect(() => {
    if (!jobs || jobs.length === 0) return

    const ordered = [...jobs].sort(
      (a, b) =>
        (a.completedAt ?? a.updatedAt) - (b.completedAt ?? b.updatedAt),
    )

    for (const job of ordered) {
      if (materializedJobs.has(job.jobId)) continue
      if (inFlightRef.current.has(job.jobId)) continue
      if (job.output === undefined) continue

      inFlightRef.current.add(job.jobId)

      void (async () => {
        try {
          const extracted = extractOutput(job.output)
          if (extracted.kind === "unknown") return

          const generation = deviceFilesGeneration()
          const saved = await saveOutputToStella(extracted, job.jobId)
          // Saved for an account that has since gone (a phone's sign-out or account switch): none of
          // it goes into the next account's Files or tabs.
          if (!deviceFilesCurrent(generation)) return
          const asset = toMediaAsset(saved)
          if (!asset) return

          const completedAt = job.completedAt ?? job.updatedAt
          const payload: DisplayPayload = {
            kind: "media",
            asset,
            jobId: job.jobId,
            madeBy: storedMediaModel(job.model)?.name ?? job.model,
            ...(typeof job.input.prompt === "string"
              ? { prompt: job.input.prompt }
              : {}),
            createdAt: completedAt,
          }

          publishMaterializedMediaPayload(payload)
          markMediaJobMaterialized(job.jobId)

          if (payload.asset.kind === "image") {
            openDisplayPayloadTab(payload, {
              activate: false,
            })
          }

          onPayloadRef.current(payload)
        } catch {} finally {
          inFlightRef.current.delete(job.jobId)
        }
      })()
    }
  }, [bootSince, jobs])

  useEffect(() => {
    if (!failedJobs || failedJobs.length === 0) return

    const ordered = [...failedJobs].sort(
      (a, b) =>
        (a.completedAt ?? a.updatedAt) - (b.completedAt ?? b.updatedAt),
    )

    for (const job of ordered) {
      if (job.kind !== "image") continue
      if (failedNotifiedJobs.has(job.jobId)) continue
      failedNotifiedJobs.add(job.jobId)
      capInMemory(failedNotifiedJobs)
      persistFailedNotifiedJobs()
      notify({
        id: `image-failed:${job.jobId}`,
        kind: "problem",
        title: t(imageGenerationFailureKey(job.error)),
      })
    }
  }, [failedJobs, t])
}
