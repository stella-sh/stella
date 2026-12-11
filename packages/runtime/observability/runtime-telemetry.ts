import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import path from "node:path";
import type { TelemetryEventBody } from "@stella/contracts/telemetry";
import {
  RemoteTelemetryClient,
  type RemoteTelemetryTransportConfig,
} from "@stella/node-shared/observability/remote-telemetry.js";
import {
  telemetryHttpEndpoint,
  telemetryHttpEnvironment,
} from "@stella/node-shared/observability/telemetry-endpoints.js";
import { getTelemetryEnabled } from "@stella/node-shared/preferences/local-preferences.js";

export type RuntimeTelemetryConfig = {
  stellaDataDirPath: string;
  authToken: string | null;
  isDev?: boolean;
  release?: string;
};

let config: RuntimeTelemetryConfig | null = null;
let client: RemoteTelemetryClient | null = null;
type RuntimeTelemetryBinding = {
  root: string;
  principalScope: string;
  authToken: string;
  environment: "development" | "production";
  endpoint: string;
  release?: string;
};
let binding: RuntimeTelemetryBinding | null = null;

const environmentFor = (value: RuntimeTelemetryConfig) =>
  telemetryHttpEnvironment(
    value.isDev ?? process.env.STELLA_TELEMETRY_ENVIRONMENT !== "production",
  );

export const resolveRuntimeTelemetryPrincipalScope = (
  authToken: string | null | undefined,
): string | null => {
  const normalized = authToken?.trim();
  if (!normalized) return null;

  let identity = `credential:${normalized}`;
  try {
    const payload = JSON.parse(
      Buffer.from(normalized.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const issuer = typeof payload.iss === "string" ? payload.iss.trim() : "";
    const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
    const tokenIdentifier =
      typeof payload.tokenIdentifier === "string"
        ? payload.tokenIdentifier.trim()
        : "";
    if (issuer && subject) {
      identity = `subject:${JSON.stringify([issuer, subject])}`;
    } else if (tokenIdentifier) {
      identity = `token:${JSON.stringify(tokenIdentifier)}`;
    }
  } catch {
  }

  return createHash("sha256")
    .update("stella:runtime-telemetry-principal:v1\0")
    .update(identity)
    .digest("hex");
};

const createBinding = (
  next: RuntimeTelemetryConfig,
): RuntimeTelemetryBinding | null => {
  const authToken = next.authToken?.trim() ?? "";
  const principalScope = resolveRuntimeTelemetryPrincipalScope(authToken);
  if (!authToken || !principalScope) return null;
  const environment = environmentFor(next);
  const endpoint = telemetryHttpEndpoint(environment, authToken);
  if (!endpoint) return null;
  return {
    root: path.resolve(next.stellaDataDirPath),
    principalScope,
    authToken,
    environment,
    endpoint,
    ...(next.release ? { release: next.release } : {}),
  };
};

const createClient = (next: RuntimeTelemetryBinding): RemoteTelemetryClient =>
  new RemoteTelemetryClient({
    spoolPath: path.join(
      next.root,
      "telemetry",
      `runtime-worker-v2-${next.principalScope}.jsonl`,
    ),
    principalScope: next.principalScope,
    getContext: () => ({
      environment: next.environment,
      source: "runtime-worker",
      ...(next.release ? { release: next.release } : {}),
    }),
    getTransportConfig: (): RemoteTelemetryTransportConfig => ({
      endpoint: next.endpoint,
      authToken: next.authToken,
      principalScope: next.principalScope,
    }),
    isEnabled: () => getTelemetryEnabled(next.root),
  });

export const configureRuntimeTelemetry = (
  next: RuntimeTelemetryConfig,
): void => {
  const resolvedRoot = path.resolve(next.stellaDataDirPath);
  config = { ...next, stellaDataDirPath: resolvedRoot };
  const nextBinding = createBinding(config);

  if (
    client &&
    binding &&
    nextBinding &&
    binding.root === nextBinding.root &&
    binding.principalScope === nextBinding.principalScope
  ) {
    Object.assign(binding, nextBinding);
    return;
  }

  const previous = client;
  binding = nextBinding;
  client = nextBinding ? createClient(nextBinding) : null;

  void unlink(
    path.join(resolvedRoot, "telemetry", "runtime-worker-v1.jsonl"),
  ).catch(() => undefined);
  if (previous) {
    // Another account: what it recorded still goes, under its own sign-in. Signed out: none of it goes.
    if (nextBinding) void previous.close({ timeoutMs: 1_000 });
    else void previous.discardQueued().catch(() => undefined).then(() => previous.close({ send: false }));
  }
};

export const updateRuntimeTelemetryAuth = (authToken: string | null): void => {
  if (config) configureRuntimeTelemetry({ ...config, authToken });
};

export const recordRuntimeTelemetry = (event: TelemetryEventBody): void => {
  if (client) void client.record(event);
};

export const closeRuntimeTelemetry = async (): Promise<void> => {
  const active = client;
  client = null;
  binding = null;
  config = null;
  await active?.close({ timeoutMs: 3_000 }).catch(() => undefined);
};
