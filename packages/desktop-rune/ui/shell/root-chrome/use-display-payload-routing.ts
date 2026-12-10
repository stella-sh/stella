import { useCallback, useEffect, type RefObject } from "react";
import { useMediaMaterializer } from "@/app/media/use-media-materializer";
import {
  type DisplayTabPayload,
  normalizeDisplayPayload,
} from "@stella/contracts/desktop/display-payload";
import type { WorkspaceStageHandle } from "@/shell/workspace-stage/WorkspaceStage";
import { maybeHandleCanvasShareUrl } from "@/features/canvas-share/open-shared-canvas";
import { translateNow } from "@/shared/i18n";

type UseDisplayPayloadRoutingOptions = {
  workspaceStageRef: RefObject<WorkspaceStageHandle | null>;
};

export function useDisplayPayloadRouting({
  workspaceStageRef,
}: UseDisplayPayloadRoutingOptions): void {
  const routeDisplayPayload = useCallback(
    (payload: DisplayTabPayload) => {
      const ds = workspaceStageRef.current;
      if (!ds) return;
      ds.update(payload);
    },
    [workspaceStageRef],
  );

  useEffect(() => {
    return window.desktop?.display.onUpdate((rawPayload) => {
      const payload = normalizeDisplayPayload(rawPayload);
      if (!payload) return;
      routeDisplayPayload(payload);
    });
  }, [routeDisplayPayload]);

  useEffect(() => {
    return window.desktop?.display.onOpenShareLink?.(({ url }) => {
      maybeHandleCanvasShareUrl(url);
    });
  }, []);


  useEffect(() => {
    let cancelled = false;
    void window.desktop?.display
      ?.listTrash?.()
      ?.then((result: { items?: unknown[] } | null) => {
        if (cancelled || !result || !Array.isArray(result.items)) return;
        if (result.items.length === 0) return;
        workspaceStageRef.current?.update(
          {
            kind: "trash",
            title: translateNow("shell.display.trash.title"),
            createdAt: Date.now(),
          },
          { tab: false },
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspaceStageRef]);

  const routeMaterializedPayload = useCallback(
    (payload: DisplayTabPayload) => {
      workspaceStageRef.current?.update(payload, { tab: false });
    },
    [workspaceStageRef],
  );

  useMediaMaterializer({ onMaterialized: routeMaterializedPayload });
}
