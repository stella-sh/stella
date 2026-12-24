import { BLUEMETAL_WEBHOOK_PATH, cancelBlueMetal, pollBlueMetal, submitBlueMetal } from "./bluemetal.js";
import { cancelFal, falWebhookUrl, pollFal, submitFal } from "./fal.js";
import { metaDownloadHeaders, pollMetaVideo, submitMetaVideo } from "./meta-video.js";
import { mediaWebhookUrl, type ProviderOutcome } from "./provider.js";
import { isMuseVideoModel } from "@stella/contracts/media-models";

export type MediaProviderId = "fal" | "bluemetal" | "meta";

export type WebhookTarget = { baseUrl: string; ownerId: string; jobId: string; token: string };

export type MediaProvider = {
  id: MediaProviderId;
  keyName: "FAL_KEY" | "BLUEMETAL_API_KEY" | "META_VIDEO_API_KEY";
  firstPollMs: number;
  maxPollMs: number;
  idempotentSubmit: boolean;
  /** A submit refused as `busy` waits and is sent again, where others hand the refusal to the caller. */
  waitsWhenBusy?: boolean;
  submit(args: {
    apiKey: string;
    jobId: string;
    endpointId: string;
    input: Record<string, unknown>;
    webhook: WebhookTarget;
    env: Cloudflare.Env;
  }): Promise<{ requestId: string; status: string }>;
  poll(apiKey: string, endpointId: string, requestId: string): Promise<ProviderOutcome>;
  cancel(apiKey: string, endpointId: string, requestId: string): Promise<void>;
  downloadHeaders?(apiKey: string, url: string): Record<string, string>;
};

const secret = (env: Cloudflare.Env, name: string): string | null => {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const FAL: MediaProvider = {
  id: "fal",
  keyName: "FAL_KEY",
  firstPollMs: 2 * 60_000,
  maxPollMs: 10 * 60_000,
  idempotentSubmit: false,
  submit: ({ apiKey, endpointId, input, webhook }) =>
    submitFal({ apiKey, endpointId, input, webhookUrl: falWebhookUrl(webhook) }),
  poll: pollFal,
  cancel: cancelFal,
};

const BLUEMETAL: MediaProvider = {
  id: "bluemetal",
  keyName: "BLUEMETAL_API_KEY",
  firstPollMs: 35_000,
  maxPollMs: 60_000,
  idempotentSubmit: true,
  submit: ({ apiKey, jobId, input, webhook, env }) =>
    submitBlueMetal({
      apiKey,
      jobId,
      input,
      webhookUrl: secret(env, "BLUEMETAL_WEBHOOK_SECRET") ? mediaWebhookUrl(BLUEMETAL_WEBHOOK_PATH, webhook) : null,
    }),
  poll: (apiKey, _endpointId, requestId) => pollBlueMetal(apiKey, requestId),
  cancel: (apiKey, _endpointId, requestId) => cancelBlueMetal(apiKey, requestId),
};

// No webhook: a video takes well under a minute, and Meta has no way to stop one.
const META_VIDEO: MediaProvider = {
  id: "meta",
  keyName: "META_VIDEO_API_KEY",
  firstPollMs: 15_000,
  maxPollMs: 15_000,
  idempotentSubmit: false,
  waitsWhenBusy: true,
  submit: ({ apiKey, jobId, input }) => submitMetaVideo({ apiKey, jobId, input }),
  poll: (apiKey, _endpointId, requestId) => pollMetaVideo(apiKey, requestId),
  cancel: async () => undefined,
  downloadHeaders: metaDownloadHeaders,
};

export const mediaProvider = (modelId: string): MediaProvider =>
  modelId.startsWith("bluemetal/") ? BLUEMETAL : isMuseVideoModel(modelId) ? META_VIDEO : FAL;

export const providerKey = (env: Cloudflare.Env, provider: MediaProvider): string | null => secret(env, provider.keyName);
