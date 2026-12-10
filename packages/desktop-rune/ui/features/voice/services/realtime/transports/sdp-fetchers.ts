import { translateNow } from "@/shared/i18n";
import {
  VOICE_CALL_ATTEMPT_PARAM,
  VOICE_LEASE_HEADER,
  VOICE_LIVE_SDP_PATH,
} from "@stella/contracts/backend/voice";
import { voiceBackendFetch } from "../../voice-backend";
import type { SdpAnswerFetcher } from "./types";

export const bearerSdpFetcher =
  (endpoint: string, bearerToken: string): SdpAnswerFetcher =>
  async (sdpOffer, signal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/sdp",
      },
      body: sdpOffer,
      signal,
    });
    if (!response.ok) {
      throw new Error(translateNow("features.voice.errors.sdpFailed", { status: response.status }));
    }
    return response.text();
  };

export const stellaProxiedSdpFetcher =
  (leaseId: string, callAttempt?: string): SdpAnswerFetcher =>
  async (sdpOffer, signal) => {
    const path = callAttempt
      ? `${VOICE_LIVE_SDP_PATH}?${VOICE_CALL_ATTEMPT_PARAM}=${encodeURIComponent(callAttempt)}`
      : VOICE_LIVE_SDP_PATH;
    const response = await voiceBackendFetch(path, {
      body: sdpOffer,
      contentType: "application/sdp",
      headers: { [VOICE_LEASE_HEADER]: leaseId },
      signal,
    });
    return response.text();
  };
