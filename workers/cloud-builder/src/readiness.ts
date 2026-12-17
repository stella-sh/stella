import { parseHybridJwsSecret } from "@stella/contracts/hybrid-jws";
import { isSandboxStandardTier } from "./instance-size.js";
import { isValidSandboxIdleTimeoutMs } from "./sandbox-lifecycle.js";
import { isValidServiceBearerSecret } from "./service-bearer.js";
import { isTurnStateArchiveFormat } from "./turn-state-archive.js";

export const CLOUD_BUILDER_REQUIRED_FIELDS = [
  "Sandbox",
  "BUILD_SESSIONS",
  "ORCHESTRATOR_SESSIONS",
  "OWNER_GATES",
  "BROWSER_GATEWAY",
  "MODEL_GATEWAY",
  "APP_BUILDS",
  "APP_ROUTES",
  "BACKUP_BUCKET",
  "AGENT_HOME",
  "CONVERSATION_ARCHIVE",
  "LOADER",
  "BUILDER_SERVICE_SECRET",
  "TURN_TIMEOUT_MS",
  "SANDBOX_IDLE_TIMEOUT_MS",
  "MODEL_GATEWAY_URL",
  "CLOUD_BUILDER_PUBLIC_URL",
  "CAPABILITY_SIGNING_KEY",
  "CAPABILITY_SIGNING_KID",
] as const;

export type CloudBuilderRequiredField =
  (typeof CLOUD_BUILDER_REQUIRED_FIELDS)[number];

export type CloudBuilderRotationField =
  | "BUILDER_SERVICE_SECRET_V2"
  | "BETTER_AUTH_SECRET_V2"
  | "OWNER_SECRETS_KEK_V2";

type HybridKeyField =
  | "CAPABILITY_HYBRID_SIGNING_KEY"
  | "CAPABILITY_HYBRID_SIGNING_KID"
  | "SESSION_JWT_HYBRID_KEY"
  | "SESSION_JWT_HYBRID_KID";

const HYBRID_KEY_PAIRS = [
  ["CAPABILITY_HYBRID_SIGNING_KID", "CAPABILITY_HYBRID_SIGNING_KEY"],
  ["SESSION_JWT_HYBRID_KID", "SESSION_JWT_HYBRID_KEY"],
] as const;

export type CloudBuilderReadinessInput = Partial<
  Record<
    | CloudBuilderRequiredField
    | CloudBuilderRotationField
    | HybridKeyField
    | "OWNER_SECRETS_KEK"
    | "STELLA_PLAINTEXT_STORAGE"
    | "SANDBOX_STANDARD_TIER"
    | "TURN_STATE_ARCHIVE_FORMAT",
    unknown
  >
>;

export type CloudBuilderReadiness = {
  ready: boolean;
  missing: Array<CloudBuilderRequiredField | HybridKeyField | "OWNER_SECRETS_KEK">;
  invalid: Array<
    | CloudBuilderRequiredField
    | CloudBuilderRotationField
    | HybridKeyField
    | "SANDBOX_STANDARD_TIER"
    | "TURN_STATE_ARCHIVE_FORMAT"
  >;
};

const isNonEmptyString = (value: unknown): boolean =>
  typeof value === "string" && value.trim().length > 0;

const isAesKeyBase64 = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    return atob(value.trim()).length === 32;
  } catch {
    return false;
  }
};

const rotationValidators: Readonly<
  Record<CloudBuilderRotationField, (value: unknown) => boolean>
> = {
  BUILDER_SERVICE_SECRET_V2: (value) =>
    isValidServiceBearerSecret(value) && value.length >= 32,
  BETTER_AUTH_SECRET_V2: (value) =>
    isNonEmptyString(value) && (value as string).trim().length >= 32,
  OWNER_SECRETS_KEK_V2: isAesKeyBase64,
};

const isPresent = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "";

const hasMethods = (value: unknown, methods: readonly string[]): boolean =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  methods.every(
    (method) =>
      typeof (value as Readonly<Record<string, unknown>>)[method] ===
      "function",
  );

const isPositiveIntegerString = (value: unknown): boolean => {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0;
};

const normalizedHttpsOrigin = (value: unknown): string | null => {
  if (typeof value !== "string" || value !== value.trim()) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === ""
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
};

const isHttpsOrigin = (value: unknown): boolean =>
  normalizedHttpsOrigin(value) !== null;

const validators: Readonly<
  Record<CloudBuilderRequiredField, (value: unknown) => boolean>
> = {
  Sandbox: (value) => hasMethods(value, ["getByName"]),
  BUILD_SESSIONS: (value) => hasMethods(value, ["getByName"]),
  ORCHESTRATOR_SESSIONS: (value) => hasMethods(value, ["getByName"]),
  OWNER_GATES: (value) => hasMethods(value, ["getByName"]),
  BROWSER_GATEWAY: (value) => hasMethods(value, ["fetch"]),
  MODEL_GATEWAY: (value) => hasMethods(value, ["fetch"]),
  APP_BUILDS: (value) => hasMethods(value, ["get", "put", "delete", "list"]),
  APP_ROUTES: (value) => hasMethods(value, ["get", "put", "delete", "list"]),
  BACKUP_BUCKET: (value) => hasMethods(value, ["get", "put", "delete", "list"]),
  AGENT_HOME: (value) => hasMethods(value, ["get", "put", "delete", "list"]),
  CONVERSATION_ARCHIVE: (value) =>
    hasMethods(value, ["get", "put", "delete", "list"]),
  LOADER: (value) => hasMethods(value, ["get", "load"]),
  BUILDER_SERVICE_SECRET: isValidServiceBearerSecret,
  TURN_TIMEOUT_MS: isPositiveIntegerString,
  SANDBOX_IDLE_TIMEOUT_MS: isValidSandboxIdleTimeoutMs,
  MODEL_GATEWAY_URL: isHttpsOrigin,
  CLOUD_BUILDER_PUBLIC_URL: isHttpsOrigin,
  CAPABILITY_SIGNING_KEY: (value) =>
    typeof value === "string" &&
    /-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/u.test(value),
  CAPABILITY_SIGNING_KID: (value) =>
    typeof value === "string" && /^[A-Za-z0-9._-]{1,64}$/u.test(value),
};

export const evaluateCloudBuilderReadiness = (
  input: CloudBuilderReadinessInput,
): CloudBuilderReadiness => {
  const missing: CloudBuilderReadiness["missing"] = [];
  const invalid: CloudBuilderReadiness["invalid"] = [];
  const hybridCapability = isPresent(input.CAPABILITY_HYBRID_SIGNING_KID);
  const serviceSecretV2 = isPresent(input.BUILDER_SERVICE_SECRET_V2);
  for (const field of CLOUD_BUILDER_REQUIRED_FIELDS) {
    const value = input[field];
    if (field === "BUILDER_SERVICE_SECRET" && serviceSecretV2 && !isPresent(value)) {
      continue;
    }
    if (
      (field === "CAPABILITY_SIGNING_KEY" || field === "CAPABILITY_SIGNING_KID") &&
      hybridCapability &&
      !isPresent(value)
    ) {
      continue;
    }
    if (!isPresent(value)) {
      missing.push(field);
    } else if (!validators[field](value)) {
      invalid.push(field);
    }
  }

  for (const field of Object.keys(rotationValidators) as CloudBuilderRotationField[]) {
    const value = input[field];
    if (isPresent(value) && !rotationValidators[field](value)) invalid.push(field);
  }

  for (const [kidField, keyField] of HYBRID_KEY_PAIRS) {
    if (!isPresent(input[kidField])) continue;
    if (!validators.CAPABILITY_SIGNING_KID(input[kidField])) invalid.push(kidField);
    if (!isPresent(input[keyField])) missing.push(keyField);
    else if (typeof input[keyField] !== "string" || !parseHybridJwsSecret(input[keyField])) invalid.push(keyField);
  }

  if (isPresent(input.SANDBOX_STANDARD_TIER) && !isSandboxStandardTier(input.SANDBOX_STANDARD_TIER)) {
    invalid.push("SANDBOX_STANDARD_TIER");
  }

  if (
    isPresent(input.TURN_STATE_ARCHIVE_FORMAT) &&
    !isTurnStateArchiveFormat(input.TURN_STATE_ARCHIVE_FORMAT)
  ) {
    invalid.push("TURN_STATE_ARCHIVE_FORMAT");
  }

  if (
    !isPresent(input.OWNER_SECRETS_KEK) &&
    !isPresent(input.OWNER_SECRETS_KEK_V2) &&
    input.STELLA_PLAINTEXT_STORAGE !== "1"
  ) {
    missing.push("OWNER_SECRETS_KEK");
  }

  return {
    ready: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
  };
};
