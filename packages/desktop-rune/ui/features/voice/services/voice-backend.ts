import { requestAiConsent } from "@/global/ai-consent/ai-consent-gate";
import { translateNow } from "@/shared/i18n";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { backendUrl } from "@/platform/backend/backend-client";
import {
  fetchWithInactivity,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

export class VoiceConsentDeclined extends Error {}

export class VoiceBackendError extends Error {
  constructor(message: string, readonly policyDenied: boolean) {
    super(message);
    this.name = "VoiceBackendError";
  }
}

// Only the backend's explicit, non-retryable refusal: anything else stays an ordinary failure.
export const isProviderPolicyDenied = (error: unknown): boolean =>
  error instanceof VoiceBackendError && error.policyDenied;

export const voiceBackendFetch = async (
  path: string,
  init: { body: BodyInit; contentType: string; headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response> => {
  if (!backendUrl) throw new Error("VITE_STELLA_BACKEND_URL is not set.");
  // Every voice request (read aloud, transcription, live Voice) sends the person's words or audio
  // to an AI service, so none leaves before they've agreed to AI data sharing (the phone asks).
  if (!(await requestAiConsent())) throw new VoiceConsentDeclined("AI data sharing wasn't agreed to, so nothing was sent.");
  const token = await getAuthToken();
  if (!token) throw new Error(translateNow("features.voice.errors.signInRequired"));
  const response = await fetchWithInactivity(
    fetch,
    `${backendUrl}${path}`,
    {
      method: "POST",
      headers: {
        ...init.headers,
        Authorization: `Bearer ${token}`,
        "Content-Type": init.contentType,
      },
      body: init.body,
    },
    { label: "voice", idleMs: REQUEST_BUDGET_MS.transferIdle, signal: init.signal },
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    let message = detail.trim();
    let policyDenied = false;
    try {
      const parsed = JSON.parse(detail) as { error?: { message?: unknown; reason?: unknown; retryable?: unknown } };
      if (typeof parsed.error?.message === "string") message = parsed.error.message;
      policyDenied = parsed.error?.reason === "provider_policy_denied" && parsed.error.retryable === false;
    } catch {}
    throw new VoiceBackendError(
      message ? translateNow("features.voice.errors.requestFailedDetail", { status: response.status, message }) : translateNow("features.voice.errors.requestFailed", { status: response.status }),
      policyDenied,
    );
  }
  return response;
};
