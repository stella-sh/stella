import type { AgentWorkspaceSize } from "@stella/contracts/turn-plane/turn-start";

export type InstanceSize = "compact" | "small" | "heavy" | "medium" | "large";

export const INSTANCE_SIZES: readonly InstanceSize[] = ["compact", "small", "heavy", "medium", "large"];

export const isInstanceSize = (value: unknown): value is InstanceSize =>
  value === "compact" ||
  value === "small" ||
  value === "heavy" ||
  value === "medium" ||
  value === "large";

export const SANDBOX_STANDARD_TIERS = ["4g", "2g"] as const;

export type SandboxStandardTier = (typeof SANDBOX_STANDARD_TIERS)[number];

export const DEFAULT_SANDBOX_STANDARD_TIER: SandboxStandardTier = "4g";

export const isSandboxStandardTier = (value: unknown): value is SandboxStandardTier =>
  typeof value === "string" &&
  (SANDBOX_STANDARD_TIERS as readonly string[]).includes(value.trim().toLowerCase());

export const defaultStandardInstanceSize = (
  env?: { SANDBOX_STANDARD_TIER?: string } | undefined,
): InstanceSize => {
  const raw = env?.SANDBOX_STANDARD_TIER?.trim().toLowerCase();
  if (raw === "2g" || raw === "compact") return "compact";
  return "small";
};

export type ContainerInstance =
  | "standard-4"
  | { vcpu: number; memoryMib: number; diskMb: number };

export const INSTANCE_TIERS: Record<
  InstanceSize,
  {
    instance: ContainerInstance;
    instanceType: string;
    vCpu: number;
    memoryBytes: number;
    diskBytes: number;
  }
> = {
  compact: {
    instance: { vcpu: 1, memoryMib: 2 * 1024, diskMb: 20_000 },
    instanceType: "custom-1-2g-20g",
    vCpu: 1,
    memoryBytes: 2 * 1024 ** 3,
    diskBytes: 20_000 * 1000 ** 2,
  },
  small: {
    instance: { vcpu: 1, memoryMib: 4 * 1024, diskMb: 20_000 },
    instanceType: "custom-1-4g-20g",
    vCpu: 1,
    memoryBytes: 4 * 1024 ** 3,
    diskBytes: 20_000 * 1000 ** 2,
  },
  heavy: {
    instance: { vcpu: 1, memoryMib: 4 * 1024, diskMb: 20_000 },
    instanceType: "custom-1-4g-20g",
    vCpu: 1,
    memoryBytes: 4 * 1024 ** 3,
    diskBytes: 20_000 * 1000 ** 2,
  },
  medium: {
    instance: { vcpu: 2, memoryMib: 8 * 1024, diskMb: 20_000 },
    instanceType: "custom-2-8g-20g",
    vCpu: 2,
    memoryBytes: 8 * 1024 ** 3,
    diskBytes: 20_000 * 1000 ** 2,
  },
  large: {
    instance: "standard-4",
    instanceType: "standard-4",
    vCpu: 4,
    memoryBytes: 12 * 1024 ** 3,
    diskBytes: 20 * 1000 ** 3,
  },
};

export type DiskClass = "standard" | "large";

const STANDARD_DISK_BYTES = 12_000 * 1000 ** 2;

export const diskClass = (size: InstanceSize): DiskClass =>
  INSTANCE_TIERS[size].diskBytes > STANDARD_DISK_BYTES ? "large" : "standard";

const WORKSPACE_INSTANCE_SIZES: Record<AgentWorkspaceSize, InstanceSize> = {
  large: "heavy",
  "large-v2": "medium",
  xl: "large",
};

export const initialInstanceSize = (args: {
  workspace?: AgentWorkspaceSize | undefined;
  env?: { SANDBOX_STANDARD_TIER?: string } | undefined;
}): InstanceSize =>
  args.workspace ? WORKSPACE_INSTANCE_SIZES[args.workspace] : defaultStandardInstanceSize(args.env);

export const sizeAfterOutOfMemory = (size: InstanceSize): InstanceSize | null =>
  size === "large" ? null : size === "compact" ? "heavy" : "large";

export const sizeAfterOutOfDisk = (size: InstanceSize): InstanceSize | null =>
  INSTANCE_SIZES.slice(INSTANCE_SIZES.indexOf(size) + 1).find(
    (larger) => INSTANCE_TIERS[larger].diskBytes > INSTANCE_TIERS[size].diskBytes,
  ) ?? null;

export const largerSize = (a: InstanceSize, b: InstanceSize): InstanceSize =>
  INSTANCE_SIZES.indexOf(a) >= INSTANCE_SIZES.indexOf(b) ? a : b;

const OOM_PATTERN =
  /(out of memory|oom[- ]?kill|OOMKilled|JavaScript heap out of memory|ENOMEM|Cannot allocate memory|signal 9|SIGKILL|exit(ed)? (with )?(code )?137)/i;

export const isOutOfMemoryFailure = (args: {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  message?: string;
}): boolean => {
  if (args.exitCode === 137) return true;
  const haystack = [args.stderr, args.stdout, args.message]
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .slice(-8_000);
  return OOM_PATTERN.test(haystack);
};

const GB = 1000 ** 3;

export const describeInstanceSize = (size: InstanceSize): string => {
  const tier = INSTANCE_TIERS[size];
  return `${tier.vCpu} vCPU, ${tier.memoryBytes / 1024 ** 3} GiB memory, ${Math.round(tier.diskBytes / GB)} GB disk`;
};
