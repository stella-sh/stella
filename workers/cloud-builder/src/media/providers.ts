import { BLUEMETAL_WEBHOOK_PATH, cancelBlueMetal, pollBlueMetal, submitBlueMetal } from "./bluemetal.js";
import { cancelFal, falWebhookUrl, pollFal, submitFal } from "./fal.js";
import { mediaWebhookUrl, type ProviderOutcome } from "./provider.js";

export type MediaProviderId = "fal" | "bluemetal";

export type WebhookTarget = { baseUrl: string; ownerId: string; jobId: string; token: string };

/** How Stella runs a model's jobs: which key, how to submit, poll and cancel, and how soon to look. */
export type MediaProvider = {
  id: MediaProviderId;
  keyName: "FAL_KEY" | "BLUEMETAL_API_KEY";
  /** First status check after submit when no webhook has answered; then doubling up to `maxPollMs`. */
  firstPollMs: number;
  maxPollMs: number;
  /** A submit repeated with the job's id returns the first one's request instead of starting another. */
  idempotentSubmit: boolean;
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

// A song takes about half a minute, and the music player waits on it: look early and often when
// the webhook is off or late.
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
      // BlueMetal signs webhooks with the account's secret; without it here, Stella polls instead.
      webhookUrl: secret(env, "BLUEMETAL_WEBHOOK_SECRET") ? mediaWebhookUrl(BLUEMETAL_WEBHOOK_PATH, webhook) : null,
    }),
  poll: (apiKey, _endpointId, requestId) => pollBlueMetal(apiKey, requestId),
  cancel: (apiKey, _endpointId, requestId) => cancelBlueMetal(apiKey, requestId),
};

export const mediaProvider = (modelId: string): MediaProvider =>
  modelId.startsWith("bluemetal/") ? BLUEMETAL : FAL;

export const providerKey = (env: Cloudflare.Env, provider: MediaProvider): string | null => secret(env, provider.keyName);
