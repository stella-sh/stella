import { isInstanceSize, type InstanceSize } from "./instance-size.js";

export const DEFAULT_SANDBOX_IDLE_TIMEOUT_MS = 10 * 60_000;
export const MIN_SANDBOX_IDLE_TIMEOUT_MS = 30_000;
export const MAX_SANDBOX_IDLE_TIMEOUT_MS = 6 * 60 * 60_000;

export const isValidSandboxIdleTimeoutMs = (value: unknown): boolean => {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value)) return false;
  const parsed = Number(value);
  return (
    Number.isSafeInteger(parsed) &&
    parsed >= MIN_SANDBOX_IDLE_TIMEOUT_MS &&
    parsed <= MAX_SANDBOX_IDLE_TIMEOUT_MS
  );
};

export const resolveSandboxIdleTimeoutMs = (
  env?: { SANDBOX_IDLE_TIMEOUT_MS?: string } | undefined,
): number => {
  const parsed = Number(env?.SANDBOX_IDLE_TIMEOUT_MS);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
  return Math.min(MAX_SANDBOX_IDLE_TIMEOUT_MS, Math.max(MIN_SANDBOX_IDLE_TIMEOUT_MS, parsed));
};

export const SANDBOX_WORKLOADS = ["app-build", "world"] as const;

export type SandboxWorkload = (typeof SANDBOX_WORKLOADS)[number];

export type SandboxTarget = Readonly<{
  sandboxId: string;
  size: InstanceSize;
  workload: SandboxWorkload;
}>;

export type WorldSandboxLifecycleIdentity = Readonly<{
  ownerId: string;
  workspaceKey: string;
}>;

export type AgentSandboxLifecycleIdentity = WorldSandboxLifecycleIdentity &
  Readonly<{ threadId: string }>;

const bytesToHex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const fingerprint = async (parts: readonly string[]): Promise<string> =>
  bytesToHex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          ["stella-sandbox-lifecycle-v1", ...parts].join("\u0000"),
        ),
      ),
    ),
  ).slice(0, 40);

export const sandboxLifecycleId = async (
  workloadPrefix: "agent" | "world",
  identity: WorldSandboxLifecycleIdentity | AgentSandboxLifecycleIdentity,
): Promise<string> => {
  if (workloadPrefix === "agent") {
    if (
      !("threadId" in identity) ||
      !identity.ownerId ||
      !identity.workspaceKey ||
      !identity.threadId
    ) {
      throw new TypeError("Agent sandbox lifecycle identity must be exact.");
    }
    return `agent-${await fingerprint([
      "agent",
      identity.ownerId,
      identity.workspaceKey,
      identity.threadId,
    ])}`;
  }
  if (
    "threadId" in identity ||
    !identity.ownerId ||
    !identity.workspaceKey
  ) {
    throw new TypeError("World sandbox lifecycle identity must be exact.");
  }
  return `world-${await fingerprint([
    "world",
    identity.ownerId,
    identity.workspaceKey,
  ])}`;
};

export type SandboxLifecycleFailureFields = Readonly<{
  failureCode:
    "aborted" | "deadline_exceeded" | "out_of_memory" | "sandbox_rpc_failed";
  errorName: string;
  detailBytes: number;
  detailBytesCapped: boolean;
}>;

export class SandboxLifecycleDeferredError extends Error {
  constructor() {
    super("Sandbox retirement is pending and will be retried.");
    this.name = "SandboxLifecycleDeferredError";
  }
}

const FAILURE_DETAIL_BYTE_CAP = 4_096;

export const sandboxLifecycleFailureFields = (
  error: unknown,
): SandboxLifecycleFailureFields => {
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  const detail =
    error instanceof Error
      ? `${error.name}:${error.message}`
      : typeof error === "string"
        ? error
        : "unknown";
  const bytes = new TextEncoder().encode(detail).byteLength;
  const failureCode = name.includes("abort")
    ? "aborted"
    : name.includes("timeout") || name.includes("deadline")
      ? "deadline_exceeded"
      : name.includes("outofmemory") || name.includes("out_of_memory")
        ? "out_of_memory"
        : "sandbox_rpc_failed";
  const errorName = (
    error instanceof Error ? error.constructor.name || error.name : "unknown"
  )
    .replace(/[^A-Za-z0-9]/gu, "")
    .slice(0, 40);
  return {
    failureCode,
    errorName: errorName || "unknown",
    detailBytes: Math.min(bytes, FAILURE_DETAIL_BYTE_CAP),
    detailBytesCapped: bytes > FAILURE_DETAIL_BYTE_CAP,
  };
};

export type SandboxDestroyDebt = Readonly<{
  schemaVersion: 1;
  kind: "destroy-pending";
  target: SandboxTarget;
  createdAt: number;
  attemptCount: number;
  nextAttemptAt: number;
  lastAttemptAt?: number;
  keepSnapshot: boolean;
}>;

export const SANDBOX_DESTROY_DEBT_PREFIX =
  "sandbox-lifecycle:v1:destroy-pending:";

export const SANDBOX_DESTROY_RETRY_BASE_MS = 1_000;
export const SANDBOX_DESTROY_RETRY_MAX_MS = 15 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);


export const isSandboxWorkload = (value: unknown): value is SandboxWorkload =>
  typeof value === "string" &&
  (SANDBOX_WORKLOADS as readonly string[]).includes(value);

export const parseSandboxTarget = (value: unknown): SandboxTarget | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.sandboxId !== "string" ||
    value.sandboxId.length === 0 ||
    !isInstanceSize(value.size) ||
    !isSandboxWorkload(value.workload)
  ) {
    return null;
  }
  return {
    sandboxId: value.sandboxId,
    size: value.size,
    workload: value.workload,
  };
};

export const sameSandboxTarget = (
  left: SandboxTarget,
  right: SandboxTarget,
): boolean =>
  left.sandboxId === right.sandboxId &&
  left.size === right.size &&
  left.workload === right.workload;

export const sandboxDestroyDebtKey = (target: SandboxTarget): string =>
  `${SANDBOX_DESTROY_DEBT_PREFIX}${encodeURIComponent(target.workload)}:${encodeURIComponent(
    target.size,
  )}:${encodeURIComponent(target.sandboxId)}`;

export const isSandboxDestroyDebtKey = (key: string): boolean =>
  key.startsWith(SANDBOX_DESTROY_DEBT_PREFIX);

export const parseSandboxDestroyDebt = (
  value: unknown,
): SandboxDestroyDebt | null => {
  if (!isRecord(value)) return null;
  const target = parseSandboxTarget(value.target);
  if (
    value.schemaVersion !== 1 ||
    value.kind !== "destroy-pending" ||
    !target ||
    !Number.isSafeInteger(value.createdAt) ||
    (value.createdAt as number) < 0 ||
    !Number.isSafeInteger(value.attemptCount) ||
    (value.attemptCount as number) < 0 ||
    !Number.isSafeInteger(value.nextAttemptAt) ||
    (value.nextAttemptAt as number) < (value.createdAt as number) ||
    (value.lastAttemptAt !== undefined &&
      (!Number.isSafeInteger(value.lastAttemptAt) ||
        (value.lastAttemptAt as number) < (value.createdAt as number) ||
        (value.lastAttemptAt as number) > (value.nextAttemptAt as number))) ||
    (value.keepSnapshot !== undefined && typeof value.keepSnapshot !== "boolean")
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    kind: "destroy-pending",
    target,
    createdAt: value.createdAt as number,
    attemptCount: value.attemptCount as number,
    nextAttemptAt: value.nextAttemptAt as number,
    ...(value.lastAttemptAt === undefined
      ? {}
      : { lastAttemptAt: value.lastAttemptAt as number }),
    keepSnapshot: value.keepSnapshot !== false,
  };
};

const checkedTimestamp = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer.`);
  }
  return value;
};

export const sandboxDestroyRetryDelayMs = (attemptCount: number): number => {
  checkedTimestamp(attemptCount, "attemptCount");
  if (attemptCount === 0) return 0;
  const capExponent = Math.ceil(
    Math.log2(SANDBOX_DESTROY_RETRY_MAX_MS / SANDBOX_DESTROY_RETRY_BASE_MS),
  );
  const exponent = Math.min(attemptCount - 1, capExponent);
  return Math.min(
    SANDBOX_DESTROY_RETRY_MAX_MS,
    SANDBOX_DESTROY_RETRY_BASE_MS * 2 ** exponent,
  );
};

export const createSandboxDestroyDebt = (
  target: SandboxTarget,
  createdAt: number,
  keepSnapshot: boolean,
): SandboxDestroyDebt => ({
  schemaVersion: 1,
  kind: "destroy-pending",
  target: { ...target },
  createdAt: checkedTimestamp(createdAt, "createdAt"),
  attemptCount: 0,
  nextAttemptAt: createdAt,
  keepSnapshot,
});

export const advanceSandboxDestroyDebt = (
  debt: SandboxDestroyDebt,
  failedAt: number,
): SandboxDestroyDebt => {
  const timestamp = checkedTimestamp(failedAt, "failedAt");
  if (timestamp < debt.createdAt) {
    throw new RangeError("failedAt cannot be earlier than debt creation.");
  }
  const attemptCount = Math.min(Number.MAX_SAFE_INTEGER, debt.attemptCount + 1);
  const delay = sandboxDestroyRetryDelayMs(attemptCount);
  return {
    ...debt,
    target: { ...debt.target },
    attemptCount,
    lastAttemptAt: timestamp,
    nextAttemptAt: Math.min(Number.MAX_SAFE_INTEGER, timestamp + delay),
  };
};

export const isSandboxDestroyDue = (
  debt: SandboxDestroyDebt,
  now: number,
): boolean => checkedTimestamp(now, "now") >= debt.nextAttemptAt;

export type SandboxLifecycleStorage = Readonly<{
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  transaction<T>(
    closure: (transaction: SandboxLifecycleTransaction) => Promise<T>,
  ): Promise<T>;
}>;

export type SandboxLifecycleTransaction = Readonly<{
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}>;

export type SandboxLifecycleListStorage = Readonly<{
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
}>;

export const readSandboxDestroyDebt = async (
  storage: Pick<SandboxLifecycleStorage, "get">,
  target: SandboxTarget,
): Promise<SandboxDestroyDebt | null> => {
  const debt = parseSandboxDestroyDebt(
    await storage.get<unknown>(sandboxDestroyDebtKey(target)),
  );
  return debt && sameSandboxTarget(debt.target, target) ? debt : null;
};

// Durable Objects have one alarm.
export const persistSandboxDestroyDebt = async (
  storage: Pick<SandboxLifecycleStorage, "transaction">,
  debt: SandboxDestroyDebt,
): Promise<void> => {
  await storage.transaction(async (transaction) => {
    await transaction.put(sandboxDestroyDebtKey(debt.target), debt);
    const existingAlarm = await transaction.getAlarm();
    await transaction.setAlarm(
      existingAlarm === null
        ? debt.nextAttemptAt
        : Math.min(existingAlarm, debt.nextAttemptAt),
    );
  });
};

export const clearSandboxDestroyDebt = async (
  storage: Pick<SandboxLifecycleStorage, "delete">,
  debt: SandboxDestroyDebt,
): Promise<boolean> => await storage.delete(sandboxDestroyDebtKey(debt.target));

export const parseSandboxDestroyDebtEntries = (
  entries: Iterable<readonly [string, unknown]>,
): readonly SandboxDestroyDebt[] => {
  const debts: SandboxDestroyDebt[] = [];
  for (const [key, value] of entries) {
    if (!isSandboxDestroyDebtKey(key)) continue;
    const debt = parseSandboxDestroyDebt(value);
    if (!debt || key !== sandboxDestroyDebtKey(debt.target)) continue;
    debts.push(debt);
  }
  return debts;
};

export const listSandboxDestroyDebts = async (
  storage: SandboxLifecycleListStorage,
): Promise<readonly SandboxDestroyDebt[]> =>
  parseSandboxDestroyDebtEntries(
    await storage.list<unknown>({ prefix: SANDBOX_DESTROY_DEBT_PREFIX }),
  );
