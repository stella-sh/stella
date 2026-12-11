import { getAuthHeaders } from "@/global/auth/services/auth-token";
import type { CatalogApiResponse } from "@/global/settings/lib/model-catalog";
import { STELLA_MODELS_PATH } from "@stella/contracts/stella-api";
import { backendUrl } from "./backend-client";
import {
  fetchWithDeadline,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

let last: { etag: string; body: CatalogApiResponse } | null = null;

export const fetchStellaModels = async (): Promise<CatalogApiResponse> => {
  if (!backendUrl) throw new Error("VITE_STELLA_BACKEND_URL is not set.");
  const headers = await getAuthHeaders(
    last ? { "If-None-Match": last.etag } : {},
  );
  const response = await fetchWithDeadline(
    fetch,
    `${backendUrl}${STELLA_MODELS_PATH}`,
    { headers },
    { label: "model list", timeoutMs: REQUEST_BUDGET_MS.lookup },
  );
  if (response.status === 304 && last) return last.body;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as CatalogApiResponse;
  const etag = response.headers.get("etag");
  last = etag ? { etag, body } : null;
  return body;
};
