import { useEffect, useState } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import {
  fetchWithInactivity,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";
import { translateNow } from "@/shared/i18n";

type State = {
  key: string | null;
  html: string | null;
  error: string | null;
  loading: boolean;
};

export const useCloudDriveHtml = (
  drivePath: string | null,
  version?: number | string,
): { html: string | null; error: string | null; loading: boolean } => {
  const key = drivePath ? `${drivePath}:${version ?? 0}` : null;
  const [state, setState] = useState<State>({
    key: null,
    html: null,
    error: null,
    loading: Boolean(drivePath),
  });

  useEffect(() => {
    if (!drivePath || !key) return;
    let cancelled = false;
    const controller = new AbortController();
    setState({ key, html: null, error: null, loading: true });
    void (async () => {
      try {
        const { url } = await backendClient.call("drive.fileUrl", {
          path: drivePath,
        });
        const response = await fetchWithInactivity(
          fetch,
          url,
          {},
          {
            label: "Drive file",
            idleMs: REQUEST_BUDGET_MS.transferIdle,
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          throw new Error(translateNow("cloudDrive.file.fetchFailedStatus", { status: response.status }));
        }
        const html = await response.text();
        if (!cancelled) setState({ key, html, error: null, loading: false });
      } catch (error) {
        if (cancelled) return;
        setState({
          key,
          html: null,
          error: error instanceof Error ? error.message : String(error),
          loading: false,
        });
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [drivePath, key]);

  if (!key) return { html: null, error: null, loading: false };
  if (state.key !== key) return { html: null, error: null, loading: true };
  return { html: state.html, error: state.error, loading: state.loading };
};
